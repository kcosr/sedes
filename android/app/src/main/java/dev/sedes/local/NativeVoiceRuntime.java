package dev.sedes.local;

import android.app.Application;
import android.content.Context;
import android.content.Intent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import androidx.core.content.ContextCompat;
import dev.sedes.local.NativeVoiceControls.Feedback;
import dev.sedes.local.NativeVoiceDiagnostics.Headset;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import dev.sedes.local.NativeVoiceWidgetState.Frame;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.HashSet;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicReferenceFieldUpdater;
import java.util.function.BiConsumer;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import okhttp3.Call;
import org.json.JSONArray;
import org.json.JSONObject;

/** Single native owner of settings, transient voice work and durable input recovery. */
final class NativeVoiceRuntime implements NativeVoiceAudio.Listener, NativeClientControls.Owner {
    interface Reply { void done(JSONObject value); void failed(String code, String message); }
    interface Observer { void event(String name, JSONObject value); }
    /** Automatic read-only receipt lookups per uncertain input before waiting for session or stream re-establishment. */
    static final int RECONCILE_ATTEMPTS = 8;
    /**
     * The server flushes the transient lane's queued policy before its application-live marker. A live stream still
     * without valid policy after this bound has no usable lane and fails; slow or silent handshakes are the read timeout's.
     */
    static final long POLICY_AFTER_LIVE_MS = 2000;
    private static NativeVoiceRuntime instance;
    static synchronized NativeVoiceRuntime current() { return instance; }
    static synchronized NativeVoiceRuntime get(Context context) {
        if (instance == null) {
            Application app = (Application) context.getApplicationContext();
            instance = new NativeVoiceRuntime(app);
            app.registerActivityLifecycleCallbacks(instance.links);
        }
        return instance;
    }
    private final Context context;
    private final Handler handler, main = new Handler(Looper.getMainLooper());
    private final NativeVoiceStore store;
    private final NativeDictationStore dictations;
    private NativeDictationStore.Recording retainedDictation;
    private boolean dictationLoading, dictationOperationPending, dictationStorageError;
    private long dictationOperationRevision;
    private final Set<String> discardedDictations = new HashSet<>();
    private final NativeVoiceHttp http = new NativeVoiceHttp();
    private final NativeClientControls clientControls;
    final NativeClientLinks links;
    private final NativeRealtimeVoice realtime;
    private volatile String clientConnectionToken;
    private String voiceStreamId, earlyToken, lastOutputOwner;
    private final NativeEarlyInterest earlyInterest = new NativeEarlyInterest();
    private long openedInterestRevision;
    private Call interestCall;
    private NativeEarlyReplyPreferences earlyPreferences = NativeEarlyReplyPreferences.defaults();
    private final Map<String, NativeEarlyReply> earlyReplies = new HashMap<>();
    private final Runnable earlyDeadline = this::expireEarlyReplies;
    private LongSupplier earlyClock = SystemClock::elapsedRealtime;
    // A delayed summary can arrive after the source turn has handed off or already started listening.
    // Only the capture that closed a turn may continue it. A later control replaces that owner with null.
    private final Map<String, String> closedSummaryListens = new LinkedHashMap<>();
    private final NativeClientActionQueue clientActions = new NativeClientActionQueue();
    interface RecordingBackend {
        Call preflight(NativeVoiceSettings settings, String credential, NativeSpeechCatalog.PreflightResult result);
        NativeSpeechTransport open(NativeSpeechTransport.Config config);
    }
    private final RecordingBackend recordingBackend;
    private NativeSpeechTransport speech;
    private String speechCredential;
    private boolean speechCredentialError;
    private String catalogStatus = "idle", catalogError;
    private JSONObject speechCatalog;
    private NativeSpeechCatalogCache catalogCache;
    private Call catalogCall, credentialTestCall;
    private Reply credentialTestReply;
    private long speechGeneration, catalogGeneration;
    private final NativeVoiceAudio audio;
    final NativeVoiceDiagnostics diagnostics = new NativeVoiceDiagnostics(System::currentTimeMillis, SystemClock::elapsedRealtime);
    final VoiceInputCapture inputCaptures = new VoiceInputCapture(SystemClock::elapsedRealtime);
    private final NativeVoiceQueue queue = new NativeVoiceQueue(this::queueEvent);
    private final CopyOnWriteArrayList<Observer> observers = new CopyOnWriteArrayList<>();
    private final ArrayDeque<JSONObject> errors = new ArrayDeque<>();
    private final Map<String, Call> admissions = new HashMap<>();
    private final Set<String> cancelledAdmissions = new HashSet<>();
    /** Only live-process inputs proved not to have been admitted may resume automatically on control reconnect. */
    private final Set<String> waitingClientAdmissions = new HashSet<>();
    /** Journal exists, but its first durable handoff still owns the initial Send. */
    private final Set<String> preparingAdmissions = new HashSet<>();
    private final Map<String, Recovery> recoveries = new HashMap<>();
    /** Live bridge reservations survive cancellation only to settle their original recording, never to send natively. */
    private final Map<String, Active> claimedComposerHandoffs = new HashMap<>();
    private final NativeVoiceComposerSubmissions composerSubmissions = new NativeVoiceComposerSubmissions();
    interface ComposerSubmissionScheduler { void schedule(Runnable callback, long delayMs); }
    private LongSupplier composerSubmissionClock = SystemClock::elapsedRealtime;
    private ComposerSubmissionScheduler composerSubmissionScheduler;
    private NativeVoiceSettings settings = NativeVoiceSettings.defaults();
    private NativeVoiceEnvironment dictationEnvironment = NativeVoiceEnvironment.defaults();
    private NativeVoiceUploadPreferences uploadPreferences = NativeVoiceUploadPreferences.defaults();
    private String profileId, origin, identity, binding, credential, csrf, originId;
    private String phase = "off", foregroundThread, foregroundTitle, composerMode = "queue";
    private boolean foregroundModeKnown;
    /** Last viewed thread survives activity hiding so resuming the same route is not navigation. */
    private String lastViewedThread;
    private JSONObject nextRecordingTarget;
    /** Transient destination for this authenticated voice session, independent of the active audio item. */
    private JSONObject retainedVoiceTarget;
    /** Fences controls captured while idle across target changes and idle/active/idle transitions. */
    private long idleTargetRevision;
    private boolean foregroundVisible, foregroundComposerAvailable, sessionStarted, policyKnown, streamFailureReported;
    private int streamFailures;
    private volatile boolean nativeVisible;
    /** Invalidates a queued local UI event even if navigation or visibility changes back before dispatch. */
    private volatile Object inputSubmissionContext = new Object();
    /** Composer sends survive navigation, but a visibility interruption still revokes an unclaimed handoff. */
    private volatile Object composerVisibilityContext = new Object();
    private static final AtomicReferenceFieldUpdater<NativeVoiceRuntime, Object> INPUT_CONTEXT =
        AtomicReferenceFieldUpdater.newUpdater(NativeVoiceRuntime.class, Object.class, "inputSubmissionContext");
    private volatile String sessionStartId;
    private String attachedSessionId;
    private volatile Frame widget;
    // The icon is device UI. An idle Realtime session has no foreground microphone service.
    private NativeVoiceOverlay overlay;
    private volatile Feedback expandedOverlay;
    FloatingVoicePlugin floatingPlugin;
    private volatile FloatingVoicePlugin.Options floatingOptions = new FloatingVoicePlugin.Options(false, false, true, false, false);
    enum FloatingDisplay { DISABLED, HIDDEN, VISIBLE }
    private volatile FloatingDisplay floatingDisplay = FloatingDisplay.DISABLED;
    private final CopyOnWriteArrayList<Runnable> floatingObservers = new CopyOnWriteArrayList<>();
    private volatile ControlRequest floatingRequest;
    private volatile ControlStart controlStart;
    // A call still owns its foreground service until ended(). Only then may speech acquire it.
    private ControlStart speechAfterCall;
    // The visible owner can be the floating handoff window or the widget menu itself.
    private record ControlStart(String speechMode, long connection, long revision, long call,
            BooleanSupplier visible, Reply reply) {}
    record ControlRequest(String widgetKey, Action action, long connection, long revision, long call,
            FloatingVoicePlugin.Options options, long expires) {
        boolean fromWidget() { return widgetKey != null; }
    }
    private final CopyOnWriteArrayList<Runnable> widgetObservers = new CopyOnWriteArrayList<>();
    private final CopyOnWriteArrayList<Runnable> lookupObservers = new CopyOnWriteArrayList<>();
    private volatile String widgetLookup;
    interface SessionStarter { void start(Intent intent); }
    private SessionStarter testSessionStarter;
    private long connectionGeneration, stateRevision, policyGeneration = -1, streamGeneration;
    private JSONObject policy;
    private volatile NativeVoiceRuntimeService service;
    private Call stream;
    private Active active;
    /** Audio callbacks submit to the bounded coordinator directly, never an unbounded actor PCM queue. */
    private volatile Active captureOwner;
    private String pendingOpenThread, pendingOpenProfile, pendingOpenOrigin, pendingOpenIdentity;
    private String published;
    private volatile JSONObject state;
    private volatile long sampledAt;
    private static final int CONTINUOUS_RETRIES = 6;
    private static final long CONTINUOUS_RETRY_MS = 250;
    private static final long NAVIGATION_TIMEOUT_MS = 10_000;
    private static final class Navigation {
        long deadline;
        Runnable timeout;
        int retries;
    }
    /** Only automatic continuations can yield a silent mic. Listen now is an explicit start. */
    private enum ListenOrigin { EXPLICIT, AFTER_SEND, AFTER_PLAYBACK }
    /** Playback can belong to a different thread than the continuous recording it borrowed. */
    private record ContinuousTarget(String threadId, String title, long inputRevision, boolean navigated, boolean speechOnly) {}
    private static final class Active {
        final String id, event, noticeThread, noticeTitle;
        /** Remains true through playback's optional capture, even after manual adoption. */
        final boolean playbackOrigin;
        String targetId, targetTitle, ttsId, announcementId, recordingId, cueId;
        boolean announcementStarted;
        // A reply override belongs only to this playback. Leave its notice, automatic
        // follow-up and the continuous session's reserved destination untouched.
        String replyThread, replyTitle;
        boolean monitorStarted;
        // An armed monitor can become a recording on confirmed speech or natural
        // playback completion. Only the former is a reply to the spoken thread.
        String monitorId;
        int interruptedSamples;
        boolean interruptedSteer;
        boolean interrupted() { return interruptedSamples > 0; }
        boolean backgroundControlStart;
        boolean widgetOrigin;
        WidgetCommand widgetCommand;
        Feedback overlayAtFinish;
        String overlaySession;
        boolean speechOnlyFinish;
        boolean speechOnly() { return widgetOrigin || speechOnlyFinish; }
        NativeClientActionQueue.Action clientAction;
        volatile boolean clientNavigationPending;
        volatile Object clientNavigationResetContext;
        boolean clientNavigationConsidered;
        /** A notification's proposed follow-up destination cannot replace its spoken thread before validation. */
        boolean recordingTargetAccepted;
        /** A turn's reserved speech does not retain its destination until the freshness check permits playback. */
        boolean playbackTargetAccepted;
        volatile String captureId;
        String lastAudioId;
        String completionCueId;
        Runnable afterCompletionCue;
        /** Previous microphone request whose audio focus authorizes the next silent retry. */
        String blankRetryOf;
        long listenInputRevision = -1;
        // This intent belongs only to this live recording. It is never persisted in a recovery journal.
        boolean continuous, lateToggleBlocked;
        // Carry the session origin through waits and playback independently of one-shot Send/Listen now.
        boolean speechOnlyLoop;
        void endContinuousSession() { continuous = false; speechOnlyLoop = false; lateToggleBlocked = true; }
        int rearmRetries, interruptionRetries;
        String listenSourceTurnId;
        boolean listenProgressMuted;
        NativeVoiceFirstUpdate firstUpdate;
        String silentCompletionTurn;
        ListenOrigin listenOrigin = ListenOrigin.EXPLICIT;
        ContinuousTarget resume, interruptedResume;
        // A navigation after speech onset belongs to the next message only.
        String nextThreadId, nextThreadTitle;
        ContinuousTarget navigationTarget(String thread, String title) {
            return new ContinuousTarget(thread, title, -1, true, speechOnlyLoop);
        }
        ContinuousTarget continuousTarget() {
            if (nextThreadId != null) return navigationTarget(nextThreadId, nextThreadTitle);
            if (resume != null) return resume;
            if (interruptedResume != null && !targetId.equals(interruptedResume.threadId)) return interruptedResume;
            // A successful submission advances the destination's input revision.
            return new ContinuousTarget(targetId, targetTitle, -1, false, speechOnlyLoop);
        }
        Navigation navigation;
        boolean retargetPending;
        boolean automatic, followUp, replayListening, manualInputValidation, stopped, recognitionFinalized, submissionNotified, clientListenStart;
        /** Explicit playback replies retain their live-client gate independently of target revalidation. */
        boolean manualClientRequired;
        /** Fresh current manual-input authority, independent of historical playback or notification turns. */
        String manualActivityToken;
        long clientVoiceExpiresAt;
        NativeSpeechTransport.Request speechRequest, stagedRequest;
        String stagedId;
        NativeEarlyReply.Part earlyPart, stagedPart;
        boolean terminalPrepared, terminalValidationNeeded, releaseAfterDrain, outputSubmitted, responseBodyDrained;
        int listenBodyChunk = -1;
        String failureAfterDrain;
        int speechLimit;
        Runnable speechTimeout, stagedTimeout;
        volatile NativeVoiceRecording recording;
        NativeSpeechTransport recognitionTransport;
        NativeDictationStore.Recording record;
        NativeVoiceSettings recordingSettings;
        NativeVoiceEnvironment.Preset recordingEnvironment;
        String recordingAudioQuality = "original";
        RecordingStart recordingStart;
        Call preflight;
        Call inputContextRequest;
        Call deliveryPreferenceRequest;
        /** The initiating automatic turn owns its final microphone gate even after default-held adoption. */
        boolean automaticStart, readyValidationStarted, heldAuthorityResetPending;
        volatile NativeVoiceCapturePolicy capturePolicy;
        VoiceInputCapture.Clip inputTrace;
        final Object captureLock = new Object();
        boolean adopted, defaultHeld, keepListening, reconnecting, recordingMutationPending, recoveryRecognition, recoverySend;
        volatile boolean captureStopping, captureEnded, endpointReached;
        boolean finishIntentSaved, finishQueued;
        boolean frozenSteer;
        /** Non-null only when this recording committed to the original composer's draft at finish. */
        Object frozenComposerContext;
        long frozenComposerGeneration;
        String frozenComposerThread;
        long lastPcmElapsed, longDictationDeadline;
        String frozenOrigin, mutationId, recordingBinding;
        String completedText;
        boolean completedMaySubmit, completionReceived;
        NativeVoiceRecording.FinishReason finishReason;
        NativeVoiceCapturePolicy.End endpoint;
        /** A server notification; null for manual work and replays, so notification-only paths skip them. */
        NativeVoiceQueue.Item notification;
        /** A local, user-requested replay: no envelope, client turn action, or notification policy. */
        final NativeVoiceQueue.Item replay;
        final List<String> chunks;
        int chunk;
        JSONObject admission;
        boolean completeAdmissionAfterSwitch;
        NativeVoiceComposerHandoff composerHandoff;
        Active(NativeVoiceQueue.Item item, int limit) {
            id = item.id; event = item.event; noticeThread = item.threadId; noticeTitle = item.threadTitle;
            boolean redirected = item.early != null && item.early.replyThread != null;
            replyThread = redirected ? item.early.replyThread : noticeThread;
            replyTitle = redirected ? item.early.replyTitle : noticeTitle;
            monitorStarted = redirected;
            targetId = item.targetId(); targetTitle = targetId != null && targetId.equals(item.threadId) ? item.threadTitle : null;
            automatic = item.automatic; followUp = item.followUp;
            notification = item.isReplay() ? null : item; replay = item.isReplay() ? item : null;
            speechLimit = limit; chunks = item.early == null ? NativeVoiceQueue.chunks(item.speech, limit) : new ArrayList<>();
            listenBodyChunk = item.listenBodyChunk(chunks);
            playbackOrigin = item.audible();
            playbackTargetAccepted = playbackOrigin && !item.hasInputRevision();
        }
        Active(String threadId, String title) {
            id = UUID.randomUUID().toString(); event = "manual"; noticeThread = threadId; noticeTitle = title;
            targetId = threadId; targetTitle = title; notification = null; replay = null; chunks = new ArrayList<>();
            playbackOrigin = false;
        }
    }
    /** In-memory read-only reconciliation of one journaled input for the current binding. */
    private static final class Recovery { long token; Call call; int attempts; boolean reported; }
    private static final class RecordingStart {
        // Journal and adopted snapshot are written/read only by the serial worker until its callback publishes them.
        NativeDictationStore.Journal journal;
        NativeDictationStore.Recording adopted;
        volatile boolean cancelled;
        Active replacement;
    }
    private NativeVoiceRuntime(Context context) {
        this(context, new RecordingBackend() {
            public Call preflight(NativeVoiceSettings settings, String credential, NativeSpeechCatalog.PreflightResult result) {
                return NativeSpeechCatalog.preflight(settings, credential, result);
            }
            public NativeSpeechTransport open(NativeSpeechTransport.Config config) {
                return new NativeSpeechTransport(config, SystemClock::elapsedRealtime, NativeVoiceOpusEncoder::new);
            }
        });
    }
    NativeVoiceRuntime(Context context, RecordingBackend recordingBackend) {
        this.recordingBackend = recordingBackend;
        this.context = context; store = new NativeVoiceStore(context); dictations = new NativeDictationStore(context);
        HandlerThread thread = new HandlerThread("sedes-native-voice"); thread.start(); handler = new Handler(thread.getLooper());
        composerSubmissionScheduler = (callback, delayMs) -> handler.postDelayed(callback, delayMs);
        audio = new NativeVoiceAudio(context, this, diagnostics);
        clientControls = new NativeClientControls(http, handler::post, handler::postDelayed, SystemClock::elapsedRealtime, this);
        links = new NativeClientLinks(main::post, handler::post, handler::postDelayed,
            url -> NativeClientLinks.launch(context, url),
            () -> !nativeVisible && NativeVoiceControls.unlocked(context) && Settings.canDrawOverlays(context));
        realtime = new NativeRealtimeVoice(context, handler, main, new NativeRealtimeVoice.Owner() {
            @Override public boolean registered(long generation, String clientId) {
                return generation == connectionGeneration && binding != null && csrf != null && clientConnectionToken != null &&
                    originId != null && (clientId == null || clientId.equals(originId));
            }
            @Override public Call request(String method, String path, JSONObject body, NativeVoiceHttp.Result result) {
                return http.request(origin, credential, csrf, method, path, body, result);
            }
            @Override public void changed() { publish(); }
            @Override public void ended() {
                ControlStart next = speechAfterCall;
                speechAfterCall = null;
                stopSession();
                phase = "off";
                if (next != null) beginSpeechStart(next);
                else resumeEnabledSession();
                publish();
            }
            @Override public void authenticationLost(long generation) { NativeVoiceRuntime.this.authenticationLost(401, generation); }
        });
        publish();
        // Retirement does not depend on pairing or configuring voice, and failures remain visible in native state.
        handler.post(() -> {
            try { new SpeechCredentialStore(context); }
            catch (Exception error) { speechCredentialError = true; report("speech_credential_cleanup_failed"); }
        });
    }
    // These device-owned diagnostic controls neither require a connection nor mutate voice state.
    void setDiagnosticsEnabled(boolean enabled) { diagnostics.enabled(enabled); }
    JSONObject readDiagnostics() { return diagnostics.read(); }
    void clearDiagnostics() { diagnostics.clear(); }
    private void traceComposer(NativeVoiceDiagnostics.ComposerEvent event, Active item) {
        diagnostics.recordComposer(event, item == null ? null : item.recordingId, connectionGeneration,
            nativeVisible, foregroundVisible, foregroundComposerAvailable,
            item != null && Objects.equals(item.targetId, foregroundThread),
            item != null && item.frozenComposerContext != null);
    }
    private void trace(NativeVoiceDiagnostics.Event event, String id, String kind, int chunk, String reason) {
        diagnostics.record(event, id, kind, connectionGeneration, streamGeneration, policyGeneration,
            queue.size(), queue.bytes(), chunk, reason);
    }
    private void traceFrame(NativeVoiceDiagnostics.Event event, JSONObject value, String reason) {
        try {
            JSONObject payload = value == null ? null : value.optJSONObject("payload");
            trace(event, value == null ? null : value.optString("sourceEventId", null),
                payload == null ? null : payload.optString("event", null), -1, reason);
        } catch (RuntimeException ignored) {}
    }
    private void traceItem(NativeVoiceDiagnostics.Event event, NativeVoiceQueue.Item item, String reason) {
        trace(event, item.isReplay() ? null : item.id, item.event, -1, reason);
    }
    /** Terminal queue decisions release presentation barriers; duplicates still belong to their original item. */
    private void queueEvent(NativeVoiceDiagnostics.Event event, NativeVoiceQueue.Item item, String reason) {
        traceItem(event, item, reason);
        if (event != NativeVoiceDiagnostics.Event.DROPPED || !item.automatic || "duplicate".equals(reason)) return;
        if ("stopped".equals(reason) || "skipped".equals(reason)) closeSummaryListen(item);
        if (item.opening()) {
            if ("stopped".equals(reason) || "skipped".equals(reason)) item.early.skipped = true;
            item.early.detach(); handler.post(this::drain); return;
        }
        if (!("ineligible".equals(reason) || "overflow".equals(reason) || "progress_evicted".equals(reason) ||
            "coalesced".equals(reason) || "settings_changed".equals(reason) || "notification_connection_lost".equals(reason) ||
            "notification_policy_changed".equals(reason) || "invalid_notification_policy".equals(reason)))
            discardNoticeActions(item);
        clientActions.drained(item.id);
        // Queue mutation may still hold an iterator. Start work only after its operation has returned.
        handler.post(this::drain);
    }
    private void traceActive(NativeVoiceDiagnostics.Event event, Active item, String reason) {
        trace(event, item.notification == null ? null : item.id, item.event, item.chunk, reason);
    }
    JSONObject snapshot() { return NativeVoiceJson.copy(state); }
    // The overlay can appear minutes into a call. Advance the sample without reading
    // the owner-thread media session or driving bridge events with a timer.
    JSONObject overlaySnapshot() {
        JSONObject published = state;
        JSONObject call = published.optJSONObject("realtime");
        JSONObject timing = call.optJSONObject("timing");
        if (timing == null) return published;
        NativeRealtimeVoice.CallTime clock = new NativeRealtimeVoice.CallTime(timing.optLong("activeMilliseconds"),
            timing.optLong("standbyMilliseconds"), timing.optLong("videoMilliseconds"), sampledAt);
        JSONObject result = NativeVoiceJson.copy(published);
        NativeVoiceJson.put(result.optJSONObject("realtime"), "timing", clock.at(SystemClock.elapsedRealtime(),
            call.optBoolean("standby"), call.optBoolean("videoSharing")).snapshot());
        return result;
    }
    // A foreground refresh or a new WebView can arrive long after the last published call change.
    private JSONObject currentSnapshot() {
        JSONObject result = snapshot();
        if (realtime.active()) NativeVoiceJson.put(result.optJSONObject("realtime"), "timing", realtime.timing());
        return result;
    }
    void observe(Observer observer) { observers.add(observer); audio.monitorDevices(true); handler.post(this::deliverPendingOpen); }
    void unobserve(Observer observer) { observers.remove(observer); if (observers.isEmpty()) audio.monitorDevices(false); }
    @Override public void inputDevicesChanged() { handler.post(() -> emit("inputDevicesChanged", NativeVoiceJson.object("devices", audio.devices()))); }
    void setTestSessionStarter(SessionStarter starter) {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_session_starter_unavailable");
        testSessionStarter = starter;
    }
    /** Owner-thread test seam for the actual watchdog callback without changing the presentation bound. */
    void setTestComposerSubmissionTiming(LongSupplier clock, ComposerSubmissionScheduler scheduler) {
        if (!BuildConfig.DEBUG) throw new IllegalStateException("test_composer_timing_unavailable");
        composerSubmissionClock = Objects.requireNonNull(clock);
        composerSubmissionScheduler = Objects.requireNonNull(scheduler);
    }
    boolean mainActivityVisible() { return nativeVisible; }

    // Only the current expansion may reserve speech-only routing or receive a confirmed send.
    void overlayExpanded(Feedback owner, boolean expanded) {
        if (expanded) expandedOverlay = owner;
        else if (expandedOverlay == owner) expandedOverlay = null;
    }

    // Off and idle Realtime have no speech service. Tie their icon to the live connection.
    String overlaySession() {
        return overlaySession(widget, state);
    }
    static String overlaySession(Frame current, JSONObject snapshot) {
        if (current == null || snapshot == null ||
                current.scope().connection() != snapshot.optLong("connectionGeneration") || snapshot.isNull("identity")) return null;
        String mode = snapshot.optJSONObject("settings").optString("audioMode");
        return switch (mode) {
            case "realtime", "off" -> mode + "-" + current.scope().connection();
            case "input", "speak" -> current.scope().session();
            default -> null;
        };
    }
    boolean showOverlay(String expectedSession) {
        if (android.os.Build.VERSION.SDK_INT < 30 || expectedSession == null || !expectedSession.equals(overlaySession())) return false;
        if (overlay == null) overlay = new NativeVoiceOverlay(context, this);
        return overlay.show(expectedSession);
    }
    void dismissOverlay() {
        if (android.os.Build.VERSION.SDK_INT >= 30 && overlay != null) overlay.close();
    }
    void observeFloating(Runnable observer) { floatingObservers.add(observer); }
    void unobserveFloating(Runnable observer) { floatingObservers.remove(observer); }
    private void updateFloating() {
        if (!floatingObservers.isEmpty()) main.post(() -> { for (Runnable observer : floatingObservers) observer.run(); });
    }
    boolean floatingEnabled() { return floatingDisplay != FloatingDisplay.DISABLED; }
    boolean floatingVisible() { return floatingDisplay == FloatingDisplay.VISIBLE; }
    boolean floatingControlVisible() { return floatingVisible() && NativeVoiceControls.unlocked(context); }
    boolean hideFloatingInApp() { return nativeVisible && floatingOptions.hideInApp(); }
    boolean showFloatingCost() { return floatingOptions.showCost(); }
    boolean floatingTapToRecord() { return floatingOptions.tapToRecord(); }
    void configureFloating(FloatingVoicePlugin.Options options) {
        if (floatingOptions.equals(options)) return;
        floatingOptions = options;
        updateFloating();
    }
    void floatingVisibility(FloatingDisplay display) {
        if (floatingDisplay == display) return;
        floatingDisplay = display;
        if (!floatingVisible()) floatingRequest = null;
        if (floatingPlugin != null) floatingPlugin.visibilityChanged();
        handler.post(() -> { observeRealtimeStatus(); publish(); });
    }

    void nativeVisibility(boolean visible) {
        boolean changed = visible != nativeVisible;
        if (changed) {
            inputSubmissionContext = new Object(); composerVisibilityContext = new Object();
        }
        // Also gate the main-thread service launch immediately when Android pauses the activity.
        nativeVisible = visible;
        // Switching apps can leave the voice snapshot unchanged, especially in Off or idle Realtime.
        if (changed && floatingOptions.hideInApp()) updateFloating();
        handler.post(() -> {
            if (!visible) {
                if (foregroundVisible && active == null) invalidateIdleTarget();
                foregroundVisible = false; foregroundComposerAvailable = false; foregroundThread = null; foregroundTitle = null;
                retireUnseenInputRequests();
            }
            if (changed && visible && nativeVisible) { expireEarlyReplies(); resumeEnabledSession(); }
            observeRealtimeStatus();
            publish();
        });
    }
    void command(String action, JSONObject args, boolean userInitiated, Reply reply) {
        command(action, args, userInitiated, state.optLong("connectionGeneration"), reply);
    }
    void command(String action, JSONObject args, boolean userInitiated, long expectedConnectionGeneration, Reply reply) {
        handler.post(() -> {
            try {
                if (!action.equals("setConnection") && !action.equals("getState") && !action.equals("listInputDevices") &&
                    !action.equals("settleComposerSubmission") &&
                    expectedConnectionGeneration != connectionGeneration &&
                    !(action.equals("completeComposerHandoff") && settlesOriginalComposerClaim(args, expectedConnectionGeneration)))
                    throw new IllegalStateException("connection_changed");
                switch (action) {
                    case "setConnection": setConnection(args, reply); return;
                    case "disconnect": NativeVoiceJson.keys(args); disconnect(true); break;
                    case "updateSettings":
                        if (switchFromAppCall(args, userInitiated, reply)) return;
                        updateSettings(args, userInitiated); break;
                    case "setEarlyReplyPlayback": setEarlyReplyPlayback(args); break;
                    case "setDictationEnvironment": setDictationEnvironment(args); break;
                    case "setSpeechAudioQuality": setSpeechAudioQuality(args); break;
                    case "refreshSpeechCatalog":
                        NativeVoiceJson.keys(args, "force");
                        if (binding == null) throw new IllegalStateException("authentication_required");
                        refreshSpeechCatalog(NativeVoiceJson.bool(args, "force")); break;
                    case "setForegroundContext": foreground(args); break;
                    case "claimComposerHandoff": claimComposerHandoff(args); break;
                    case "completeComposerHandoff": completeComposerHandoff(args, expectedConnectionGeneration); break;
                    case "settleComposerSubmission": settleComposerSubmission(args, expectedConnectionGeneration); break;
                    case "setNextRecordingTarget": setNextRecordingTarget(args); break;
                    case "releaseRetainedVoiceTarget":
                        NativeVoiceJson.keys(args, "expectedRetainedRevision");
                        releaseRetainedVoiceTarget(NativeVoiceJson.integer(args, "expectedRetainedRevision", 0, 9007199254740991L)); break;
                    case "startManualListen": manual(args); break;
                    case "startRealtimeCall": startRealtimeCall(args, userInitiated); break;
                    case "setRealtimeMuted":
                        NativeVoiceJson.keys(args, "expectedRealtimeGeneration", "muted");
                        realtime.mute(realtimeGeneration(args), NativeVoiceJson.bool(args, "muted")); break;
                    case "endRealtimeCall":
                        NativeVoiceJson.keys(args, "expectedRealtimeGeneration");
                        realtime.end(realtimeGeneration(args)); break;
                    case "speakReply": speakReply(args); break;
                    case "retargetActiveRecognition": retarget(args, reply); return;
                    case "retargetInterruption": retargetInterruption(args); break;
                    case "setKeepListening": setKeepListening(args, reply); return;
                    case "setContinuousDictation": setContinuousDictation(args); break;
                    case "sendRecording": sendRecording(args); break;
                    case "retryRecordingRecognition": retryRecordingRecognition(args, reply); return;
                    case "sendRecoveredRecording": sendRecoveredRecording(args, reply); return;
                    case "readRecognizedRecordingText": readRecognizedRecordingText(args, reply); return;
                    case "copyRecognizedRecordingText": copyRecognizedRecordingText(args, reply); return;
                    case "discardRecording": discardRecording(args, reply); return;
                    case "skipCurrentPlayback":
                        NativeVoiceJson.keys(args, "interactionId");
                        requireInteraction(NativeVoiceJson.string(args, "interactionId", 160)); skipByUser(); break;
                    case "recordDuringPlayback":
                        NativeVoiceJson.keys(args, "interactionId");
                        requireInteraction(NativeVoiceJson.string(args, "interactionId", 160)); recordDuringPlayback(); break;
                    case "stopPlayback":
                        NativeVoiceJson.keys(args, "interactionId");
                        requireInteraction(NativeVoiceJson.string(args, "interactionId", 160)); stopPlayback(); break;
                    case "stopCurrentInteraction":
                        NativeVoiceJson.keys(args, "interactionId");
                        requireInteraction(NativeVoiceJson.string(args, "interactionId", 160)); stopInteraction(); break;
                    case "resumeInput": NativeVoiceJson.keys(args, "mutationId"); resumeInput(NativeVoiceJson.string(args, "mutationId", 160)); break;
                    case "discardInput": NativeVoiceJson.keys(args, "mutationId"); discardInput(NativeVoiceJson.string(args, "mutationId", 160)); break;
                    case "listInputDevices": NativeVoiceJson.keys(args); reply.done(NativeVoiceJson.object("devices", audio.devices())); return;
                    case "getState": NativeVoiceJson.keys(args); reply.done(currentSnapshot()); return;
                    default: throw new IllegalArgumentException("unknown_voice_action");
                }
                publish(); reply.done(snapshot());
            } catch (Exception error) {
                String code = code(error);
                publish();
                reply.failed(code, message(code));
            }
        });
    }
    /** Only stable machine codes cross the bridge; arbitrary platform exception text does not. */
    static String code(Exception error) {
        String code = error.getMessage();
        if (error instanceof NativeVoiceJson.InvalidFieldException && code != null && code.matches("invalid_[a-z][A-Za-z0-9_]{0,71}")) return code;
        return code != null && code.matches("[a-z][a-z0-9_]{0,79}") ? code : "voice_action_failed";
    }
    private void setConnection(JSONObject args, Reply reply) throws Exception {
        NativeVoiceJson.keys(args, "profileId", "serverOrigin", "identity", "reconnect");
        boolean reconnect = args.has("reconnect") && NativeVoiceJson.bool(args, "reconnect");
        String nextProfile = NativeVoiceJson.string(args, "profileId", 160);
        String nextOrigin = NativeVoiceSettings.origin(NativeVoiceJson.string(args, "serverOrigin", 2048));
        String expectedIdentity = NativeVoiceJson.string(args, "identity", 64);
        if (!expectedIdentity.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("voice_identity_invalid");
        if (nextProfile.equals(profileId) && nextOrigin.equals(origin) && expectedIdentity.equals(identity) && binding != null && csrf != null) {
            if (reconnect && dictationStorageError) {
                if (active != null || dictationLoading || dictationOperationPending) throw new IllegalStateException("recording_operation_pending");
                restoreDictation(connectionGeneration, () -> {
                    if (!dictationStorageError) { phase = "off"; clientControls.reconnect(true); recoverOutstanding(); }
                    publish(); reply.done(snapshot());
                });
                return;
            }
            if (clientConnectionToken == null || reconnect) clientControls.reconnect(reconnect);
            reply.done(currentSnapshot()); return;
        }
        disconnect(true);
        profileId = nextProfile; origin = nextOrigin; phase = "starting";
        final long generation = connectionGeneration;
        try { credential = new ClientCredentialStore(context).getCredential(profileId, origin); }
        catch (Exception error) { connectionFailed("credential_storage_unavailable", reply); return; }
        publish();
        http.request(origin, credential, null, "GET", "/api/auth/status", null, (status, value, failure) -> handler.post(() -> {
            if (generation != connectionGeneration) { reply.failed("connection_changed", message("connection_changed")); return; }
            String authenticatedIdentity;
            try {
                if (status != 200 || value == null) { connectionFailed(connectionFailure(status), reply); return; }
                if (value.optBoolean("required", true) && !value.optBoolean("authenticated")) { connectionFailed("authentication_required", reply); return; }
                authenticatedIdentity = NativeVoiceJson.string(value, "navigationNamespace", 64);
            } catch (IllegalArgumentException error) { connectionFailed("connection_unavailable", reply); return; }
            if (!authenticatedIdentity.equals(expectedIdentity)) {
                phase = "error"; report("connection_identity_changed");
                reply.failed("connection_identity_changed", message("connection_identity_changed")); return;
            }
            identity = authenticatedIdentity;
            try {
                binding = NativeVoiceStore.binding(profileId, origin, identity);
                final String owner = binding;
                // Device preferences combine with only this authenticated binding's saved thread selection.
                settings = record(owner, () -> store.settings(owner));
                uploadPreferences = record(owner, store::uploadPreferences);
                dictationEnvironment = record(owner, store::dictationEnvironment);
                earlyPreferences = record(owner, store::earlyPreferences);
                audio.configure(settings); configureSpeech(true, true); publish();
            } catch (Exception error) { connectionFailed("voice_storage_unavailable", reply); return; }
            loadSession(generation, () -> restoreDictation(generation, () -> {
                phase = "off"; refreshSpeechCatalog(true);
                clientControls.connect(origin, credential);
                publish(); reply.done(snapshot());
            }),
                code -> {
                    if (generation == connectionGeneration) connectionFailed(code, null);
                    reply.failed(code, message(code));
                });
        }));
    }
    private static final String[] CLIENT_VOICE_FIELDS = { "audioMode", "voiceThreadId", "pinDefaultVoiceThread",
        "autoListen", "onlyVoiceThread", "ignoreOtherDevices", "followComposerMode" };
    public JSONObject clientState() {
        JSONObject voice = new JSONObject();
        for (String field : CLIENT_VOICE_FIELDS) NativeVoiceJson.put(voice, field, settings.value.opt(field));
        return NativeVoiceJson.object("runtime", NativeVoiceJson.object("foreground", nativeVisible,
            "voiceReady", canListen() || realtime.active(), "interactionActive", active != null || realtime.running()),
            "settings", NativeVoiceJson.object("revision", settings.revision, "voice", voice));
    }
    public void clientRegistered(String clientId, String token) {
        originId = clientId; clientConnectionToken = token;
        observeRealtimeStatus(); realtime.registrationChanged(); publish();
        resumeEnabledSession();
        if (sessionStarted && stream == null) connectEvents();
        resumeClientAdmissions(); recoverOutstanding(); deliverPendingOpen();
    }
    public String clientCsrf() { return csrf; }
    public void refreshClientSession(Runnable ready, Runnable retry) {
        final long generation = connectionGeneration;
        loadSession(generation, ready, code -> { if (generation == connectionGeneration) retry.run(); });
    }
    public void clientAuthenticationLost() { authenticationLost(401, connectionGeneration); }
    public void clientReplaced() {
        realtime.stop("client_connection_replaced");
        report("client_connection_replaced");
    }
    public void clientDisconnected() {
        // A failed poll can lose an acknowledgement after Android already took the link.
        links.cancelPending();
        clientConnectionToken = null; clientActions.clear();
        audio.disableInterruption();
        // Registration retries can finish much later. Never resume a mic from an interrupted session.
        boolean preparing = active != null && (active.continuous || active.interrupted() || active.widgetOrigin) &&
            (phase.equals("validating") || phase.equals("arming") || active.widgetOrigin && phase.equals("announcing") || active.resume != null);
        if (preparing) cancelActive(false, "connection_changed");
        else if (active != null) active.endContinuousSession();
        realtime.registrationChanged();
        // Full disconnect also calls here. Let its teardown finish before advancing queued speech.
        if (preparing || cancelPreparingClientVoice()) handler.post(this::drain);
        publish();
    }
    private JSONObject clientResult(String status, String reason) {
        JSONObject result = NativeVoiceJson.object("status", status, "state", clientState());
        if (reason != null) NativeVoiceJson.put(result, "reason", reason);
        return result;
    }
    public void openLink(JSONObject command, BooleanSupplier fresh, Consumer<JSONObject> reply) {
        if (clientConnectionToken == null) {
            reply.accept(clientResult("noop", "client_in_background"));
            return;
        }
        links.open(command, fresh, outcome -> reply.accept(clientResult(outcome.status, outcome.reason)));
    }
    public JSONObject clientCommand(JSONObject command) {
        try {
            NativeVoiceJson.keys(command, "id", "action", "expiresAt", "sourceThreadId", "sourceTurnId", "threadId", "threadTitle",
                "listen", "expectedRevision", "patch", "replyEventId", "replyStreamIds", "turnId", "assistantResult");
            String id = NativeVoiceJson.string(command, "id", 128), action = NativeVoiceJson.string(command, "action", 32);
            String sourceThread = NativeVoiceJson.string(command, "sourceThreadId", 128);
            String sourceTurn = NativeVoiceJson.string(command, "sourceTurnId", 128);
            if (!action.equals("turn_settled") && (command.has("replyEventId") || command.has("replyStreamIds")))
                throw new IllegalArgumentException("invalid_client_action");
            long expires = NativeVoiceJson.integer(command, "expiresAt", 0, Long.MAX_VALUE);
            if (expires <= System.currentTimeMillis()) return clientResult("noop", "expired");
            if (action.equals("settings.get")) return clientResult("applied", null);
            if (action.equals("turn_cancelled")) {
                if (!clientActions.cancel(id, sourceThread, sourceTurn))
                    return clientResult("noop", "superseded");
                drain(); return clientResult("applied", "source_turn_cancelled");
            }
            if (action.equals("settings.update")) {
                JSONObject patch = NativeVoiceJson.copy(NativeVoiceJson.requiredObject(command, "patch"));
                NativeVoiceJson.keys(patch, CLIENT_VOICE_FIELDS);
                if (patch.has("voiceThreadId")) NativeVoiceJson.put(patch, "voiceThreadTitle",
                    patch.isNull("voiceThreadId") ? null : NativeVoiceJson.nullableString(command, "threadTitle", 512));
                long before = settings.revision;
                try { updateSettings(NativeVoiceJson.object("expectedRevision", NativeVoiceJson.integer(command, "expectedRevision", 0, Long.MAX_VALUE), "patch", patch), true, SettingsOrigin.REMOTE); }
                catch (Exception error) {
                    // Settings persist before permission/foreground/setup gates. Report what actually happened.
                    if (settings.revision != before) { publish(); emit("settingsChanged", snapshot()); }
                    return clientResult(settings.revision != before ? "applied" : "failed", code(error));
                }
                return clientResult("applied", sessionStartId != null ? "voice_starting" : null);
            }
            if (action.equals("turn_settled")) {
                if (!command.has("replyEventId")) throw new IllegalArgumentException("invalid_client_action");
                String reply = NativeVoiceJson.nullableString(command, "replyEventId", 128), replyStream = null;
                JSONArray streams = command.optJSONArray("replyStreamIds");
                if (streams == null || streams.length() > 128 || (reply == null) != (streams.length() == 0))
                    throw new IllegalArgumentException("invalid_client_action");
                Set<String> seenStreams = new HashSet<>();
                for (int i = 0; i < streams.length(); i++) {
                    Object candidate = streams.opt(i);
                    if (!(candidate instanceof String) || !seenStreams.add((String) candidate) || !((String) candidate).matches(
                        "(?i)([a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)"))
                        throw new IllegalArgumentException("invalid_client_action");
                    if (candidate.equals(voiceStreamId)) replyStream = (String) candidate;
                }
                if (!clientActions.settle(id, sourceThread, sourceTurn, reply, replyStream, expires)) return clientResult("noop", "superseded");
                // A late summary does not own the source completion's deferred end/switch barrier.
                if (playingSpeech() && active.notification != null && active.notification.summaryFor(sourceThread, sourceTurn))
                    cancelPresentation("client_action_superseded");
                applyClientActions(); return clientResult("accepted", "waiting_for_playback_drain");
            }
            if (action.equals("replay_turn")) {
                // Immediate and never staged: a staged action would suppress its source turn's follow-up listen.
                JSONObject request = clientReplayRequest(command);
                if (!settings.active()) return clientResult("noop", "voice_off");
                String reason;
                try { reason = queueReplay(request).reason; }
                catch (Exception refused) { reason = code(refused); }
                finally { publish(); }
                return clientResult(replayCommandStatus(reason), reason);
            }
            if (!action.equals("end_interaction") && !action.equals("switch_thread")) throw new IllegalArgumentException("invalid_client_action");
            if (action.equals("end_interaction") && (!settings.active() || !sessionStarted)) return clientResult("noop", "no_active_voice_interaction");
            boolean voiceOnly = false;
            if (action.equals("switch_thread")) {
                NativeVoiceJson.string(command, "threadId", 128);
                boolean listen = NativeVoiceJson.bool(command, "listen");
                if (listen && settings.realtime()) return clientResult("noop", "voice_off");
                if (!nativeVisible || observers.isEmpty()) {
                    if (!listen) return clientResult("noop", "client_in_background");
                    if (!settings.active()) return clientResult("noop", "voice_off");
                    if (!canListen()) return clientResult("noop", "voice_not_ready");
                    if (defaultHeldBlocked() || savedDictationBlocks() || active != null && (active.adopted || active.defaultHeld))
                        return clientResult("noop", "saved_recording_pending");
                    if (blockingDictation()) return clientResult("noop", "voice_not_ready");
                    if (active != null && !playingSpeech()) return clientResult("noop", "voice_busy");
                    voiceOnly = true;
                }
            }
            clientActions.stage(command, inputSubmissionContext, voiceOnly, System.currentTimeMillis());
            closeSummaryListen(sourceThread, sourceTurn, null);
            if (queue.discardSourceSummaries(sourceThread, sourceTurn)) publish();
            if (active != null && clientSuppressesFollowup(active.notification)) active.followUp = false;
            handler.postDelayed(() -> clientActions.expire(System.currentTimeMillis()), Math.max(0, expires - System.currentTimeMillis()));
            if (voiceOnly) return clientResult("accepted", "voice_only_after_turn_completion_and_playback");
            return clientResult("accepted", action.equals("switch_thread") && command.optBoolean("listen") && !settings.active()
                ? "navigation_accepted_voice_off" : "after_turn_completion_and_playback");
        } catch (Exception error) { return clientResult("failed", code(error)); }
    }
    private static final String[] CLIENT_REPLAY_FIELDS = { "threadId", "turnId", "assistantResult", "threadTitle" };
    /** A replay_turn command's replay, validated exactly as the bridge's speakReply arguments are. */
    static JSONObject clientReplayRequest(JSONObject command) {
        JSONObject args = NativeVoiceJson.object("variant", "phases");
        for (String field : CLIENT_REPLAY_FIELDS) if (command.has(field)) NativeVoiceJson.put(args, field, command.opt(field));
        return NativeVoiceQueue.replayRequest(args);
    }
    /** A replay_turn result status for its reason: a ReplayDisposition reason, voice_off, or a queueReplay refusal code. */
    static String replayCommandStatus(String reason) {
        switch (reason) {
            case "replay_playing": case "replay_queued": return "applied";
            case "replay_already_queued": case "voice_off": case "voice_not_ready": return "noop";
            default: return "failed";
        }
    }
    private static String clientTurn(NativeVoiceQueue.Item item) {
        // A local replay has no server envelope and no client turn actions.
        return item == null ? null : item.turnId();
    }
    private void discardNoticeActions(NativeVoiceQueue.Item item) {
        // A progress item can end or be skipped while its source turn and deferred controls are still live.
        if (item != null && !item.progress() && !item.summary()) clientActions.discardTurn(item.threadId, clientTurn(item));
    }
    private void closeSummaryListen(String threadId, String turnId, String captureId) {
        if (threadId == null || turnId == null) return;
        String source = threadId + "\n" + turnId;
        closedSummaryListens.remove(source);
        closedSummaryListens.put(source, captureId);
        if (closedSummaryListens.size() > NativeVoiceQueue.RETAINED_IDS) closedSummaryListens.remove(closedSummaryListens.keySet().iterator().next());
    }
    private void closeSummaryListen(NativeVoiceQueue.Item item) {
        if (item != null) closeSummaryListen(item.threadId, clientTurn(item), null);
    }
    private boolean clientSuppressesFollowup(NativeVoiceQueue.Item item) {
        return clientSuppressesFollowup(item, null);
    }
    private boolean clientSuppressesFollowup(NativeVoiceQueue.Item item, String retryOf) {
        if (item == null) return false;
        String turn = clientTurn(item);
        if (clientActions.suppresses(item.threadId, turn, System.currentTimeMillis())) return true;
        String source = item.threadId + "\n" + turn;
        return (item.summary() || item.requiresBodyDrain()) && closedSummaryListens.containsKey(source) &&
            (retryOf == null || !retryOf.equals(closedSummaryListens.get(source)));
    }
    /** Explicit user controls supersede a pending agent start, including its asynchronous target validation. */
    private boolean cancelPreparingClientVoice() {
        if (active == null || !active.clientListenStart || !(phase.equals("validating") || phase.equals("announcing") || phase.equals("arming"))) return false;
        cancelActive(false, "client_action_superseded"); return true;
    }
    private void clientReplyDrained(String id) { clientActions.drained(id); applyClientActions(); }
    private void applyClientActions() {
        // Hold deferred navigation as well as listening: neither may move past the pending submission.
        // Claiming can outlive the active recording after Stop or service detachment.
        if (composerSubmissionPlaybackBlocked()) return;
        // A held start has not passed its final gate; it cannot retire unrelated staged controls.
        if (active != null && active.heldAuthorityResetPending) return;
        boolean playbackBlocked = blockingDictation() || active != null && (active.adopted || active.defaultHeld);
        boolean listeningBlocked = defaultHeldBlocked() || playbackBlocked;
        NativeVoiceQueue.Item notification = active == null || playbackBlocked ? null : active.notification;
        if (notification != null && notification.summary()) notification = null;
        for (NativeClientActionQueue.Action action : clientActions.takeReady(System.currentTimeMillis(), sessionStarted && settings.active() && !playbackBlocked, voiceStreamId, active != null && !playbackBlocked,
                notification == null ? null : notification.threadId, clientTurn(notification), inputSubmissionContext, id -> !playbackBlocked && queue.contains(id))) {
            JSONObject command = action.command;
            if (!command.optString("action").equals("switch_thread")) continue;
            boolean startListen = action.listens() && settings.active() && !listeningBlocked;
            if (action.listens() && listeningBlocked) {
                if (defaultHeldBlocked() || !action.voiceOnly) report(clientListenBlockedReason());
                // A blocked microphone does not remove separately authorized foreground navigation.
                handler.post(this::applyClientActions);
            }
            if (startListen && !canListen()) { report("voice_not_ready"); startListen = false; }
            if (startListen) {
                // takeReady reserves at most one idle audio owner; another callback cannot run during this turn.
                // Every explicit listen owns one Active, independent of automatic listening. Its optional
                // navigation keeps the acceptance-time visibility fence while recording survives hiding.
                Active item = new Active(command.optString("threadId"), NativeVoiceJson.nullableString(command, "threadTitle", 512));
                item.clientListenStart = true; item.clientVoiceExpiresAt = command.optLong("expiresAt");
                item.clientAction = action; item.manualInputValidation = true; item.manualClientRequired = true;
                activate(item);
                validateTarget(active, false);
                continue;
            }
            if (action.voiceOnly || !nativeVisible || observers.isEmpty()) continue;
            final long generation = connectionGeneration;
            final String token = clientConnectionToken, target = command.optString("threadId");
            http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(target) + "/input-context", null, (status, value, error) -> handler.post(() -> {
                if (generation != connectionGeneration || !nativeVisible || !Objects.equals(token, clientConnectionToken) ||
                    command.optLong("expiresAt") <= System.currentTimeMillis() || inputSubmissionContext != action.navigationContext) return;
                if (status != 200 || value == null || !target.equals(value.optString("threadId"))) { report("target_unavailable"); return; }
                try { NativeVoiceProtocol.inputContext(value); } catch (Exception invalid) { report("invalid_input_context"); return; }
                JSONObject event = NativeVoiceJson.object("threadId", target, "profileId", profileId, "serverOrigin", origin,
                    "identity", identity, "connectionGeneration", connectionGeneration);
                main.post(() -> {
                    if (!nativeVisible || inputSubmissionContext != action.navigationContext || generation != snapshot().optLong("connectionGeneration")) return;
                    for (Observer observer : observers) observer.event("openThread", event);
                });
            }));
        }
    }
    private static JSONObject externalInputRequest(JSONObject request) {
        JSONObject body = NativeVoiceJson.copy(request); body.remove("origin"); return body;
    }
    private void connectionFailed(String code, Reply reply) {
        inputSubmissionContext = new Object();
        clearRetainedVoiceTarget();
        invalidateSpeechMetadata();
        binding = null; identity = null; originId = null; csrf = null; phase = "error"; report(code);
        if (reply != null) reply.failed(code, message(code));
    }
    /** A failed authentication probe: only 401 asks for pairing; transport, server and malformed responses are connectivity. */
    static String connectionFailure(int status) { return status == 401 ? "authentication_required" : "connection_unavailable"; }
    interface Failure { void fail(String code); }
    private boolean authenticationLost(int status, long generation) {
        if (status != 401) return false;
        if (generation == connectionGeneration) { disconnect(true); report("authentication_required"); }
        return true;
    }
    private Call loadSession(long generation, Runnable done, Failure fail) {
        return http.request(origin, credential, null, "GET", "/api/application/session", null, (status, value, failure) -> handler.post(() -> {
            if (generation != connectionGeneration) { fail.fail("connection_changed"); return; }
            if (authenticationLost(status, generation)) { fail.fail("authentication_required"); return; }
            if (status == 0 || status >= 500) { fail.fail("connection_unavailable"); return; }
            if (status != 200 || value == null) { fail.fail("session_unavailable"); return; }
            if (value.optInt("clientProtocolVersion", -1) != BuildConfig.SEDES_CLIENT_PROTOCOL_VERSION) { fail.fail("client_protocol_mismatch"); return; }
            csrf = value.optString("csrfToken", "");
            if (csrf.isEmpty()) { fail.fail("session_unavailable"); return; }
            done.run();
        }));
    }
    private void disconnect(boolean cancelIntended) {
        cancelSpeechSwitch();
        inputCaptures.clear();
        trace(NativeVoiceDiagnostics.Event.DISCONNECTED, null, null, -1, null);
        realtime.stop("connection_changed");
        clientControls.disconnect();
        links.clearHistory();
        waitingClientAdmissions.clear(); preparingAdmissions.clear();
        inputSubmissionContext = new Object();
        nextRecordingTarget = null;
        // Cancellation intent covers every journaled input, including the active admission.
        if (cancelIntended) cancelOutstanding(false);
        cancelActive(false, "connection_changed");
        for (Recovery recovery : recoveries.values()) if (recovery.call != null) recovery.call.cancel();
        recoveries.clear();
        queue.reset(); closedSummaryListens.clear(); earlyReplies.clear(); lastOutputOwner = null; handler.removeCallbacks(earlyDeadline);
        composerSubmissions.clear(); connectionGeneration++; stateRevision = 0;
        errors.clear();
        stopSession(); binding = null; identity = null; originId = null; csrf = null; credential = null;
        invalidateSpeechMetadata(); speechCredential = null; speechCredentialError = false;
        profileId = null; origin = null; settings = NativeVoiceSettings.defaults(); phase = "off";
        observeRealtimeStatus();
        retainedDictation = null; dictationLoading = false; dictationOperationPending = false; dictationStorageError = false; dictationOperationRevision++;
        policyGeneration = -1;
        foregroundVisible = false; foregroundComposerAvailable = false; foregroundThread = null; foregroundTitle = null; lastViewedThread = null;
        publish();
    }
    private boolean earlyEnabled() {
        return settings.mode().equals("speak") && settings.text("readAloud").equals("messages") && !earlyPreferences.mode.equals("off");
    }
    private void setEarlyReplyPlayback(JSONObject args) throws Exception {
        NativeVoiceJson.keys(args, "expectedEarlyReplyRevision", "earlyReplyPlayback");
        if (binding == null) throw new IllegalStateException("authentication_required");
        NativeEarlyReplyPreferences next = earlyPreferences.patch(
            NativeVoiceJson.integer(args, "expectedEarlyReplyRevision", 0, NativeEarlyReplyPreferences.MAX_REVISION),
            NativeVoiceJson.string(args, "earlyReplyPlayback", 16));
        store.earlyPreferences(next); earlyPreferences = next;
        updateEarlyInterest();
        if (active != null && active.notification != null && active.notification.opening() && phase.equals("waiting_for_reply_text"))
            speakChunk(active);
        else drain();
        publish(); emit("settingsChanged", snapshot());
    }
    private void setDictationEnvironment(JSONObject args) throws Exception {
        NativeVoiceJson.keys(args, "expectedEnvironmentRevision", "preset");
        if (binding == null) throw new IllegalStateException("authentication_required");
        NativeVoiceEnvironment next = dictationEnvironment.patch(
            NativeVoiceJson.integer(args, "expectedEnvironmentRevision", 0, 9007199254740991L),
            NativeVoiceJson.string(args, "preset", 16));
        store.dictationEnvironment(next);
        dictationEnvironment = next;
        publish(); emit("settingsChanged", snapshot());
    }
    private void setSpeechAudioQuality(JSONObject args) throws Exception {
        NativeVoiceJson.keys(args, "expectedAudioQualityRevision", "audioQuality");
        if (binding == null) throw new IllegalStateException("authentication_required");
        if (recordingBusy()) throw new IllegalStateException("recording_settings_busy");
        NativeVoiceUploadPreferences next = uploadPreferences.patch(
            NativeVoiceJson.integer(args, "expectedAudioQualityRevision", 0, 9007199254740991L),
            NativeVoiceJson.string(args, "audioQuality", 32));
        if (!next.audioQuality.equals("original")) {
            if (!settings.text("speechProvider").equals("server") || speechCatalog == null)
                throw new IllegalStateException("speech_audio_quality_unsupported");
            NativeSpeechCapabilities capabilities = NativeSpeechCatalog.serverCapabilities(speechCatalog, settings.text("sttModel"));
            validateAudioQuality(next.audioQuality, capabilities);
        }
        store.uploadPreferences(next);
        uploadPreferences = next;
        publish(); emit("settingsChanged", snapshot());
    }
    private static void validateAudioQuality(String quality, NativeSpeechCapabilities capabilities) {
        if (!quality.equals("original") && (!capabilities.provider.equals("server") || !capabilities.binaryOpus))
            throw new IllegalArgumentException("speech_audio_quality_unsupported");
    }
    private enum SettingsOrigin { DEVICE, REMOTE }

    // The in-app mode selector has already requested microphone permission. Like both native
    // menus, it must keep the call intact on denial and commit the new mode only at attachment.
    private boolean switchFromAppCall(JSONObject args, boolean userInitiated, Reply reply) {
        JSONObject patch = args.optJSONObject("patch");
        if (!realtime.running() || !settings.realtime() || patch == null || patch.length() != 1) return false;
        String mode = patch.optString("audioMode");
        if (!mode.equals("input") && !mode.equals("speak")) return false;
        NativeVoiceJson.keys(args, "expectedRevision", "patch");
        long revision = NativeVoiceJson.integer(args, "expectedRevision", 0, Long.MAX_VALUE);
        if (revision != settings.revision) throw new IllegalStateException("settings_revision_conflict");
        beginSpeechStart(new ControlStart(mode, connectionGeneration, revision,
            state.optJSONObject("realtime").optLong("generation"), () -> userInitiated && nativeVisible, reply));
        return true;
    }

    private void updateSettings(JSONObject args, boolean userInitiated) throws Exception {
        updateSettings(args, userInitiated, SettingsOrigin.DEVICE);
    }
    private void updateSettings(JSONObject args, boolean userInitiated, SettingsOrigin origin) throws Exception {
        NativeVoiceJson.keys(args, "expectedRevision", "patch");
        if (binding == null) throw new IllegalStateException("authentication_required");
        NativeVoiceSettings previous = settings;
        NativeVoiceSettings next = settings.patch(NativeVoiceJson.integer(args, "expectedRevision", 0, Long.MAX_VALUE), NativeVoiceJson.requiredObject(args, "patch"));
        if (recordingBusy() && captureSettingsChanged(previous, next)) throw new IllegalStateException("recording_settings_busy");
        boolean modeChanged = !previous.mode().equals(next.mode());
        boolean localSwitch = modeChanged && origin == SettingsOrigin.DEVICE;
        if (next.realtime() && !previous.realtime() && !localSwitch && conventionalVoicePending())
            throw new IllegalStateException("realtime_recording_pending");
        boolean leaveSpeech = localSwitch && previous.active() && !next.active();
        // Saved dictation has a single durable slot. An older, handed-off recording can still
        // occupy it while an ordinary recording is being recognized. Never overwrite that slot.
        boolean saveSend = leaveSpeech && active != null && active.finishReason == NativeVoiceRecording.FinishReason.SEND &&
            active.admission == null && (active.composerHandoff == null || !active.composerHandoff.claimed) &&
            ownsRecording(active, active.recordingId);
        if (saveSend && retainedDictation != null && !retainedDictation.id.equals(active.recordingId))
            throw new IllegalStateException("saved_recording_pending");
        store.settings(binding, next); settings = next; audio.configure(next);
        if (modeChanged) {
            cancelSpeechSwitch();
            floatingRequest = null;
        }
        if (leaveSpeech) {
            if (active != null) {
                if (saveSend) active.adopted = true;
                // A saved request already has its mutation ID. Let that request finish independently
                // of microphone ownership, even if its final disk write is still in flight.
                active.completeAdmissionAfterSwitch = active.admission != null;
                active.endContinuousSession();
            }
            clientActions.clear();
            cancelActive(false, "audio_mode_changed", false);
        }
        if (next.realtime() && next.number("realtimeGain") != previous.number("realtimeGain"))
            realtime.setGain(next.number("realtimeGain"));
        if (!next.mode().equals("speak") || !next.flag("interruptByVoice") || next.number("ttsGain") == 0 ||
            !Objects.equals(NativeVoiceInput.read(previous.value), NativeVoiceInput.read(next.value))) {
            audio.disableInterruption();
            if (active != null && active.monitorId != null && captureOwner != active &&
                (phase.equals("validating") || phase.equals("arming"))) {
                if (active.interrupted() || !next.active()) cancelActive(false, "stopped", false);
                else {
                    // Interrupt by voice can change independently of Hands-free. Retire
                    // its buffered audio and let the normal recording checks finish.
                    audio.stop();
                    active.monitorId = null;
                }
            }
        }
        boolean defaultChanged = !Objects.equals(previous.text("voiceThreadId"), next.text("voiceThreadId"));
        if (previous.realtime() && (!next.realtime() || defaultChanged && realtime.connectingToThread())) realtime.stop(null);
        updateEarlyInterest();
        boolean pinChanged = previous.flag("pinDefaultVoiceThread") != next.flag("pinDefaultVoiceThread");
        if (pinChanged || defaultChanged ||
            !Objects.equals(previous.text("voiceThreadTitle"), next.text("voiceThreadTitle"))) {
            invalidateIdleTarget();
            if (next.flag("pinDefaultVoiceThread")) clearRetainedVoiceTarget();
            else if (pinChanged && active != null) retainCurrentVoiceTarget();
        }
        if (!previous.speechConfigurationEquals(next)) configureSpeech(
            !previous.text("speechProvider").equals(next.text("speechProvider")) ||
                !previous.text("speechEndpoint").equals(next.text("speechEndpoint")), catalogConfigurationChanged(previous, next));
        if (catalogConfigurationChanged(previous, next)) refreshSpeechCatalog(true);
        else if (!previous.active() && next.active()) refreshSpeechCatalog(false);
        if (next.realtime()) {
            if (!previous.realtime()) {
                nextRecordingTarget = null;
                clientActions.clear();
                cancelActive(false, "audio_mode_changed"); queue.clear("audio_mode_changed"); stopSession(); phase = "off";
            }
        } else if (!next.active()) {
            nextRecordingTarget = null;
            clientActions.clear();
            if (!previous.realtime()) {
                if (origin == SettingsOrigin.REMOTE) cancelOutstanding(true);
                cancelActive(true, "voice_off"); queue.clear("voice_off"); composerSubmissions.clear();
            }
            if (!realtime.running()) stopSession();
            phase = "off";
        } else {
            if (!next.flag("autoListen")) { queue.cancelFollowups(); if (active != null) active.followUp = false; }
            // Auto-listen can still own the recording after the user explicitly tapped Send.
            // Changing the playback mode must not cancel its capture, recognition or delivery.
            boolean keepCapture = localSwitch && active != null &&
                (active.recordingId != null || active.recordingStart != null || active.continuous);
            if (localSwitch && next.mode().equals("input")) queue.clearReplays();
            if (localSwitch && next.mode().equals("input") && playingSpeech())
                cancelPresentation("audio_mode_changed");
            else if (modeChanged && !keepCapture && active != null && active.automatic && active.admission == null)
                cancelPresentation("audio_mode_changed");
            queue.reconfigure(next);
            if (!previous.mode().equals(next.mode())) retireUnseenInputRequests();
            if (!keepCapture && !next.flag("autoListen") && active != null && (active.automatic || active.replayListening || active.automaticStart && waitingBeforeAudio(active)) && !phase.equals("submitting") &&
                (phase.equals("validating") || phase.equals("announcing") || phase.equals("arming") || phase.equals("listening") || phase.equals("recognizing"))) cancelActive(true, "auto_listen_disabled");
            if (!keepCapture && active != null && active.automatic && active.notification != null && !policyAllows(active.notification)) cancelPresentation("voice_filter_changed");
            if (!sessionStarted && !realtime.running() && userInitiated) requestSessionStart();
            if (previous.realtime()) resumeClientAdmissions();
        }
        observeRealtimeStatus();
        publish(); emit("settingsChanged", snapshot()); drain();
    }
    private boolean conventionalVoicePending() {
        return dictationLoading || dictationOperationPending || !admissions.isEmpty() || !preparingAdmissions.isEmpty() ||
            !claimedComposerHandoffs.isEmpty() ||
            active != null && (!playingSpeech() || active.recordingId != null || active.admission != null);
    }
    private void observeRealtimeStatus() {
        realtime.observe(settings.realtime() && (nativeVisible || floatingVisible()), connectionGeneration);
    }
    private static long realtimeGeneration(JSONObject args) {
        return NativeVoiceJson.integer(args, "expectedRealtimeGeneration", 0, NativeVoiceJson.MAX_SAFE_INTEGER);
    }
    private void startRealtimeCall(JSONObject args, boolean userInitiated) {
        startRealtimeCall(args, userInitiated, null);
    }
    private void startRealtimeCall(JSONObject args, boolean userInitiated, ControlStart from) {
        NativeVoiceJson.keys(args, "expectedSettingsRevision", "target", "video", "keepSharingWithScreenOff");
        NativeRealtimeVoice.CameraMode cameraMode = NativeRealtimeVoice.CameraMode.fromStart(args);
        long revision = NativeVoiceJson.integer(args, "expectedSettingsRevision", 0, NativeVoiceJson.MAX_SAFE_INTEGER);
        if (!settings.realtime()) throw new IllegalStateException("realtime_mode_required");
        if (controlStart != null || sessionStartId != null) throw new IllegalStateException("voice_busy");
        if (revision != settings.revision) throw new IllegalStateException("settings_revision_conflict");
        if (!userInitiated || !(from == null ? nativeVisible : from.visible().getAsBoolean()))
            throw new IllegalStateException("realtime_visible_app_required");
        if (!audio.hasPermission()) throw new IllegalStateException("realtime_microphone_permission_required");
        NativeRealtimeVoice.Target target = NativeRealtimeVoice.Target.resolve(args, settings.value);
        realtime.prepare(connectionGeneration, originId, target, NativeRealtimeAudio.from(settings), cameraMode);
        controlStart = from;
        scheduleSessionStart();
    }
    boolean canPromoteCamera(NativeVoiceRuntimeService candidate) {
        return service == candidate && NativeRealtimeCameraActivity.canPromoteCamera(candidate);
    }
    void openRealtimeCamera(JSONObject args,
            BiConsumer<NativeRealtimeCameraSession, NativeRealtimeCameraSession.ScreenOff> show, Reply reply) {
        openRealtimeCamera(args, () -> nativeVisible && NativeVoiceControls.unlocked(context), show, reply);
    }
    private void openRealtimeCamera(JSONObject args, BooleanSupplier visible,
            BiConsumer<NativeRealtimeCameraSession, NativeRealtimeCameraSession.ScreenOff> show, Reply reply) {
        handler.post(() -> {
            final NativeRealtimeCameraSession camera;
            final NativeVoiceRuntimeService screenOff;
            try {
                NativeVoiceJson.keys(args, "expectedConnectionGeneration", "expectedRealtimeGeneration");
                if (NativeVoiceJson.integer(args, "expectedConnectionGeneration", 0, NativeVoiceJson.MAX_SAFE_INTEGER) != connectionGeneration)
                    throw new IllegalStateException("connection_changed");
                if (!visible.getAsBoolean() || !settings.realtime()) throw new IllegalStateException("realtime_camera_unavailable");
                long generation = realtimeGeneration(args);
                boolean keepSharing = realtime.keepSharingWithScreenOff(generation);
                screenOff = keepSharing ? service : null;
                if (keepSharing && screenOff == null) throw new IllegalStateException("realtime_camera_unavailable");
                camera = realtime.openCamera(generation);
            } catch (RuntimeException failure) {
                String code = code(failure);
                reply.failed(code, message(code));
                return;
            }
            main.post(() -> {
                try {
                    if (!visible.getAsBoolean() || !camera.valid()) throw new IllegalStateException();
                    show.accept(camera, screenOff);
                    if (!camera.valid()) throw new IllegalStateException();
                } catch (RuntimeException failure) {
                    camera.close();
                    reply.failed("realtime_camera_unavailable", message("realtime_camera_unavailable"));
                    return;
                }
                reply.done(snapshot());
            });
        });
    }
    void realtimeNotificationAction(String action, long connection, long generation) {
        handler.post(() -> {
            boolean headset = NativeVoiceRuntimeService.REALTIME_HEADSET_END.equals(action);
            if (!settings.realtime() || connection != connectionGeneration) {
                if (headset) diagnostics.headset(Headset.STALE_SESSION);
                return;
            }
            try {
                if (action.equals("realtime_mute") || action.equals("realtime_unmute"))
                    realtime.mute(generation, action.equals("realtime_mute"));
                else if (action.equals(NativeVoiceRuntimeService.REALTIME_STOP_CAMERA)) realtime.stopCamera(generation);
                else if (action.equals("realtime_end")) realtime.end(generation);
                else if (headset) {
                    if (!settings.flag("headsetControls")) diagnostics.headset(Headset.DISABLED);
                    else if (!realtime.active()) diagnostics.headset(Headset.INACTIVE);
                    else { realtime.end(generation); diagnostics.headset(Headset.END_CALL); }
                }
            } catch (IllegalStateException ignored) {
                if (headset) diagnostics.headset(Headset.FAILED);
                // A stale control cannot act on a replacement call.
            }
        });
    }
    private static boolean speechIndependent(Active item) { return item.recognitionFinalized || item.admission != null; }
    private void resumeEnabledSession() {
        if (nativeVisible && binding != null && csrf != null && originId != null && settings.active() && !realtime.running() && audio.hasPermission() &&
            speechReady()) scheduleSessionStart();
    }
    private void requestSessionStart() {
        if (sessionStarted || sessionStartId != null) return;
        // Cached settings are visible before session bootstrap finishes. Save mode edits now; bootstrap starts voice.
        if (csrf == null) return;
        if (!nativeVisible) throw new IllegalStateException("resume_from_visible_app");
        if (!audio.hasPermission()) throw new IllegalStateException("microphone_permission_required");
        if (!speechReady()) throw new IllegalStateException("speech_configuration_required");
        scheduleSessionStart();
    }
    private void scheduleSessionStart() {
        if (sessionStarted || sessionStartId != null) return;
        errors.removeIf(error -> "foreground_start_rejected".equals(error.optString("code")));
        final String startId = UUID.randomUUID().toString();
        sessionStartId = startId;
        phase = "starting";
        final long generation = connectionGeneration;
        // Registration can schedule a start without another state change before Android launches the service.
        publish();
        main.post(() -> {
            if (!currentSessionStart(generation, startId)) return;
            if (!startVisible()) { deferSessionStart(generation, startId); return; }
            Intent intent = new Intent(context, NativeVoiceRuntimeService.class).setAction(NativeVoiceRuntimeService.ACTION_START)
                .putExtra("voiceGeneration", generation).putExtra("voiceStartId", startId);
            try {
                if (BuildConfig.DEBUG && testSessionStarter != null) testSessionStarter.start(intent);
                else ContextCompat.startForegroundService(context, intent);
            } catch (Exception error) { startFailed(generation, startId); }
        });
        handler.postDelayed(() -> startFailed(generation, startId), 15000);
    }
    private boolean currentSessionStart(long generation, String startId) {
        return startId != null && startId.equals(sessionStartId) && snapshot().optLong("connectionGeneration") == generation;
    }
    boolean acceptsSessionStart(long generation, String startId) {
        return currentSessionStart(generation, startId) && startVisible();
    }
    private boolean startVisible() {
        ControlStart request = controlStart;
        return request == null ? nativeVisible : request.visible().getAsBoolean();
    }
    void deferSessionStart(long generation, String startId) {
        handler.post(() -> {
            if (!currentSessionStart(generation, startId)) return;
            if (realtime.starting()) { realtime.stop("realtime_visible_app_required"); return; }
            sessionStartId = null; phase = "off";
            failControlStart("resume_from_visible_app");
            // Visibility may have returned while this callback waited for the owner.
            resumeEnabledSession(); publish();
        });
    }
    void attached(NativeVoiceRuntimeService service, long generation, String startId) {
        handler.post(() -> {
            if (!currentSessionStart(generation, startId)) { main.post(() -> service.finishStart(generation, startId)); return; }
            sessionStartId = null;
            // Keep the previous mode until the visible window has actually obtained the
            // microphone service. Cancel, lock or a rejected start must leave Off intact.
            ControlStart start = controlStart;
            if (start != null && start.speechMode() != null) {
                try {
                    requireSpeechStart(start);
                    applyControlMode(start.speechMode());
                } catch (Exception error) {
                    failControlStart(code(error));
                    main.post(() -> service.finishStart(generation, startId));
                    phase = "off"; resumeEnabledSession(); publish();
                    return;
                }
            }
            this.service = service;
            attachedSessionId = startId;
            if (settings.realtime() && realtime.starting()) {
                if (controlStart != null && !startVisible()) { realtime.stop("realtime_visible_app_required"); return; }
                if (!audio.hasPermission()) { realtime.stop("realtime_microphone_permission_required"); return; }
                phase = "off";
                realtime.startMedia();
                publish();
            } else {
                if (binding == null || !settings.active() || !audio.hasPermission()) {
                    stopSession(); phase = "off"; publish(); return;
                }
                sessionStarted = true; phase = "idle"; connectEvents(); drain(); publish();
            }
            ControlStart request = controlStart;
            controlStart = null;
            if (request != null) request.reply().done(snapshot());
            // Snapshots are published only on change; the new owner still needs its first controls and media session state.
            JSONObject snapshot = snapshot(); main.post(() -> service.render(snapshot));
        });
    }
    void startFailed(long generation, String startId) {
        handler.post(() -> {
            if (!currentSessionStart(generation, startId)) return;
            if (realtime.starting()) { realtime.stop("realtime_visible_app_required"); return; }
            failControlStart("foreground_start_rejected");
            sessionStartId = null; sessionStarted = false; phase = "error"; report("foreground_start_rejected");
        });
    }
    void detached(NativeVoiceRuntimeService service) {
        handler.post(() -> {
            if (this.service != service) return;
            this.service = null; sessionStarted = false; clientActions.discardListens();
            audio.disableInterruption();
            realtime.stop("service_stopped");
            clearRetainedVoiceTarget();
            // A replay is a request for now, not for whenever the service next starts; drain would not filter it later.
            queue.clearReplays(); cancelActive(false, "service_stopped"); closeSpeech(); closeEvents(); phase = "off"; publish();
        });
    }
    private void failControlStart(String code) {
        ControlStart request = controlStart;
        controlStart = null;
        if (request != null) request.reply().failed(code, message(code));
    }
    private void stopSession() {
        failControlStart(settings.realtime() ? "realtime_visible_app_required" : "resume_from_visible_app");
        clearRetainedVoiceTarget();
        sessionStartId = null; sessionStarted = false; clientActions.discardListens(); closeSpeech(); audio.stop(); closeEvents();
        streamFailures = 0; streamFailureReported = false;
        NativeVoiceRuntimeService old = service; service = null;
        if (old != null) main.post(old::finish);
    }
    private void foreground(JSONObject args) {
        NativeVoiceJson.keys(args, "visible", "threadId", "threadTitle", "composerMode", "composerAvailable");
        // Validate every argument before changing any foreground state.
        boolean visible = NativeVoiceJson.bool(args, "visible");
        boolean composerAvailable = NativeVoiceJson.bool(args, "composerAvailable");
        String thread = NativeVoiceJson.nullableString(args, "threadId", 512), title = NativeVoiceJson.nullableString(args, "threadTitle", 512);
        String mode = args.has("composerMode") ? NativeVoiceJson.string(args, "composerMode", 16) : null;
        if (mode != null && !mode.equals("queue") && !mode.equals("steer")) throw new NativeVoiceJson.InvalidFieldException("composerMode");
        boolean nextVisible = visible && nativeVisible;
        String nextThread = nextVisible ? thread : null;
        boolean nextComposerAvailable = nextVisible && thread != null && composerAvailable;
        if (foregroundVisible != nextVisible) composerVisibilityContext = new Object();
        boolean viewedThreadChanged = nextThread != null && !Objects.equals(lastViewedThread, nextThread);
        boolean leftThread = foregroundThread != null && !foregroundThread.equals(nextThread);
        boolean cancelledVoice = false;
        if (foregroundVisible && nextVisible && !Objects.equals(foregroundThread, nextThread)) {
            realtime.closeCameraPanelOnNavigation();
            boolean ownNavigation = active != null && active.clientNavigationPending && Objects.equals(active.targetId, nextThread);
            if (ownNavigation) active.clientNavigationPending = false;
            else { clientActions.discardListens(); cancelledVoice = cancelPreparingClientVoice(); }
        }
        if (foregroundVisible != nextVisible || !Objects.equals(foregroundThread, nextThread) ||
            foregroundComposerAvailable != nextComposerAvailable) {
            inputSubmissionContext = new Object();
            if (active == null) invalidateIdleTarget();
        }
        foregroundVisible = nextVisible;
        foregroundComposerAvailable = nextComposerAvailable;
        foregroundThread = nextThread;
        foregroundTitle = foregroundVisible ? title : null;
        traceComposer(NativeVoiceDiagnostics.ComposerEvent.FOREGROUND_CONTEXT, active);
        if (nextThread != null) lastViewedThread = nextThread;
        // A cancelled silent start leaves navigation free to choose the idle destination.
        if (leftThread) retireUnseenInputRequests();
        if (active == null && viewedThreadChanged) {
            clearRetainedVoiceTarget();
            retainVoiceTarget(nextThread, foregroundTitle);
        } else if (retainedVoiceTarget != null && nextThread != null &&
            nextThread.equals(retainedVoiceTarget.optString("threadId"))) {
            retainVoiceTarget(nextThread, foregroundTitle);
        }
        foregroundModeKnown = mode != null;
        if (mode != null) composerMode = mode;
        if (viewedThreadChanged && active != null && active.continuous && !active.stopped)
            followContinuousNavigation(active, nextThread, foregroundTitle);
        if (cancelledVoice) drain();
    }
    /** Follow a real foreground thread change only. Merely resuming, hiding or updating a title never moves speech. */
    private void followContinuousNavigation(Active item, String thread, String title) {
        if (item.retargetPending) return;
        ContinuousTarget reserved = item.resume != null ? item.resume : item.interruptedResume;
        String current = reserved == null ? item.targetId : reserved.threadId;
        boolean changed = !thread.equals(current);
        item.nextThreadId = changed ? thread : null;
        item.nextThreadTitle = changed ? title : null;
        // Already captured words belong to the validated thread, including the brief
        // window while the worker is flushing a natural handoff to the speech detector.
        if (item.interrupted() || item.monitorId != null && captureOwner == item) return;
        if (item.resume != null) {
            if (changed && item.firstUpdate != null) expireFirstUpdate(item.firstUpdate);
            return;
        }
        if (phase.equals("validating") || phase.equals("announcing") || phase.equals("arming") && captureOwner != item) {
            if (!changed) return;
            // The replacement owns the slot while the previous journal is being retired.
            // A second navigation during cleanup only changes that reservation.
            if (dictationOperationPending && item.monitorId == null && phase.equals("validating")) {
                item.targetId = thread; item.targetTitle = title;
                item.nextThreadId = null; item.nextThreadTitle = null;
                retainVoiceTarget(thread, title);
                return;
            }
            if (item.recordingStart != null) {
                item.recordingStart.replacement = continuousRecording(item.navigationTarget(thread, title), item.listenOrigin, item.widgetCommand);
                cancelActive(false, "stopped", false);
                return;
            }
            cancelActive(false, "stopped", false);
            if (canListen() && !blockingDictation() && !defaultHeldBlocked())
                startContinuousRecording(item.navigationTarget(thread, title), item.listenOrigin, null, item.widgetCommand);
            else drain();
            return;
        }
        if (!phase.equals("listening") && !phase.equals("arming")) return;
        if (!changed) return;
        synchronized (item.captureLock) {
            if (item.endpointReached || item.captureStopping || item.capturePolicy == null ||
                item.record != null && !blank(item.record.text) || !item.capturePolicy.awaitTargetBeforeSpeech()) return;
            // From this sample on the destination is frozen if speech starts, even while the writes below run.
            item.targetId = thread; item.targetTitle = title;
            item.nextThreadId = null; item.nextThreadTitle = null;
            item.listenInputRevision = -1; item.listenSourceTurnId = null;
        }
        cancelInputContext(item);
        final Navigation navigation = new Navigation();
        item.navigation = navigation;
        startNavigationDeadline(item);
        final long generation = connectionGeneration;
        final String recordingId = item.recordingId, owner = item.recordingBinding;
        // The serial journal orders a rapid series of changes before any subsequent finish intent.
        dictationWork(() -> dictations.retarget(owner, recordingId, thread, title), (record, error) -> {
            if (!ownsRecording(item, recordingId) || item.navigation != navigation || generation != connectionGeneration) return;
            if (error != null) { failNavigation(item, code(error)); return; }
            item.record = record; acceptDictation(record);
            validateNavigation(item, navigation, generation);
        });
    }
    /** Share one deadline across startup checks. It also bounds an outstanding HTTP request. */
    private void startNavigationDeadline(Active item) {
        Navigation navigation = item.navigation;
        if (navigation == null || navigation.timeout != null) return;
        navigation.deadline = SystemClock.elapsedRealtime() + NAVIGATION_TIMEOUT_MS;
        navigation.timeout = () -> {
            if (active == item && !item.stopped && item.navigation == navigation) failNavigation(item, "target_start_timeout");
        };
        handler.postDelayed(navigation.timeout, NAVIGATION_TIMEOUT_MS);
    }
    private void endNavigation(Active item) {
        if (item.navigation != null && item.navigation.timeout != null) handler.removeCallbacks(item.navigation.timeout);
        item.navigation = null;
    }
    /** A turn can settle during either validation gate. An interruption shares a short
     * retry budget across both gates, inside the five-second microphone handoff. */
    private boolean waitForTarget(Active item, JSONObject value, Runnable retry) {
        Navigation navigation = item.navigation;
        if (navigation == null && (!item.interrupted() || item.interruptionRetries >= CONTINUOUS_RETRIES)) return false;
        if (navigation != null && SystemClock.elapsedRealtime() >= navigation.deadline) { navigation.timeout.run(); return true; }
        if (!"initializing".equals(value.optString("manualListenStatus")) || !canListen()) return false;
        long revision = value.optLong("userInputRevision");
        if (item.listenInputRevision >= 0 && revision != item.listenInputRevision) return false;
        item.listenInputRevision = revision;
        long generation = connectionGeneration;
        long delay = CONTINUOUS_RETRY_MS;
        if (navigation == null) item.interruptionRetries++;
        else if (navigation.retries++ > 0) delay = 500;
        handler.postDelayed(() -> {
            if (active != item || item.stopped || item.navigation != navigation || generation != connectionGeneration) return;
            if (navigation != null && SystemClock.elapsedRealtime() >= navigation.deadline) navigation.timeout.run();
            else retry.run();
        }, delay);
        return true;
    }
    private void validateNavigation(Active item, Navigation navigation, long generation) {
        if (active != item || item.stopped || item.navigation != navigation || generation != connectionGeneration) return;
        String thread = item.targetId;
        item.inputContextRequest = http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(thread) + "/input-context", null,
            (status, value, failure) -> handler.post(() -> {
                if (active != item || item.stopped || item.navigation != navigation || generation != connectionGeneration) return;
                item.inputContextRequest = null;
                if (authenticationLost(status, generation)) return;
                if (status != 200 || value == null || !thread.equals(value.optString("threadId"))) { failNavigation(item, "target_unavailable"); return; }
                try { NativeVoiceProtocol.inputContext(value); }
                catch (IllegalArgumentException invalid) { failNavigation(item, "invalid_input_context"); return; }
                if (waitForTarget(item, value, () -> validateNavigation(item, navigation, generation))) return;
                if (!canListen() || !continuousTargetCurrent(value, item.listenInputRevision)) {
                    failNavigation(item, "target_unavailable"); return;
                }
                item.targetTitle = NativeVoiceTitle.target(value.optString("threadTitle"));
                rememberListenContext(item, value);
                endNavigation(item);
                synchronized (item.captureLock) {
                    if (item.capturePolicy != null) item.capturePolicy.targetReady();
                }
                invalidateIdleTarget(); retainVoiceTarget(thread, item.targetTitle);
                maybeCompleteRecording(item); publish(); drain();
            }));
    }
    private void failNavigation(Active item, String reason) {
        synchronized (item.captureLock) {
            // A held recording owns a journal even for silence. Do not leave it blocking future
            // dictation when there is nothing to recover. Preserve normal recovery after speech.
            if (!item.captureStopping && item.capturePolicy != null && !item.capturePolicy.sawSpeech() &&
                (item.record == null || blank(item.record.text))) {
                item.captureStopping = true;
                item.adopted = false;
            }
        }
        failActive(reason);
    }
    private void closeSpeech() {
        if (speech != null) speech.close();
        speech = null;
    }
    private void configureSpeech(boolean reloadCredential, boolean invalidateCatalog) {
        // Recordings own a frozen transport. Playback-only edits cannot close their socket or erase their audio.
        if (active != null && (active.recordingId == null || active.captureEnded && active.recording == null) && !speechIndependent(active)) cancelActive(true, "speech_configuration_changed");
        closeSpeech(); invalidateCredentialTest();
        if (invalidateCatalog) invalidateSpeechCatalog();
        if (reloadCredential) {
            speechCredential = null; speechCredentialError = false;
            try {
                SpeechCredentialStore credentials = new SpeechCredentialStore(context);
                if (profileId != null && !settings.text("speechEndpoint").isEmpty())
                    speechCredential = credentials.getCredential(settings.text("speechProvider"), settings.text("speechEndpoint"));
            } catch (Exception error) {
                speechCredentialError = true;
                report("speech_credential_cleanup_failed".equals(error.getMessage()) ? "speech_credential_cleanup_failed" : "speech_credential_storage_unavailable");
            }
        }
        if (invalidateCatalog) restoreSpeechCatalog();
    }
    private void invalidateSpeechMetadata() {
        invalidateCredentialTest(); invalidateSpeechCatalog();
    }
    private void invalidateCredentialTest() {
        speechGeneration++;
        if (credentialTestCall != null) credentialTestCall.cancel();
        credentialTestCall = null;
        if (credentialTestReply != null) credentialTestReply.failed("speech_configuration_changed", message("speech_configuration_changed"));
        credentialTestReply = null;
    }
    private void invalidateSpeechCatalog() {
        catalogGeneration++;
        if (catalogCall != null) catalogCall.cancel();
        catalogCall = null;
        speechCatalog = null; catalogCache = null; catalogStatus = "idle"; catalogError = null;
    }
    private void restoreSpeechCatalog() {
        if (binding == null || speechCredentialError) return;
        try {
            catalogCache = store.speechCatalog(binding, NativeSpeechCatalogCache.scope(binding, settings, speechCredential));
            if (catalogCache != null) { speechCatalog = NativeVoiceJson.copy(catalogCache.catalog); catalogStatus = "ready"; }
        } catch (NativeVoiceStore.CorruptRecord error) {
            // Discovery is disposable; a damaged cache must not reset voice settings or prevent authentication.
            try { store.removeSpeechCatalog(binding); } catch (Exception ignored) {}
        } catch (Exception ignored) { /* Keep unreadable records intact and revalidate metadata over the network. */ }
    }
    private void discardStoredSpeechCatalog() {
        try { store.removeSpeechCatalog(binding); }
        catch (Exception ignored) { /* Credential changes must remain available even when disposable cache I/O fails. */ }
    }
    static boolean catalogConfigurationChanged(NativeVoiceSettings previous, NativeVoiceSettings next) {
        for (String key : new String[] { "speechProvider", "speechEndpoint", "sttModel", "ttsModel" })
            if (!previous.text(key).equals(next.text(key))) return true;
        return false;
    }
    /** Native dialog only: the bridge never accepts, returns or publishes provider secrets. */
    void speechCredentialAction(long expectedGeneration, long expectedRevision, String action, String secret, Reply reply) {
        handler.post(() -> {
            try {
                if (connectionGeneration != expectedGeneration) throw new IllegalStateException("connection_changed");
                if (binding == null) throw new IllegalStateException("authentication_required");
                if (settings.revision != expectedRevision) throw new IllegalStateException("settings_revision_conflict");
                if (!action.equals("test") && recordingBusy()) throw new IllegalStateException("recording_settings_busy");
                SpeechCredentialStore credentials = new SpeechCredentialStore(context);
                switch (action) {
                    case "save":
                        discardStoredSpeechCatalog();
                        credentials.setCredential(settings.text("speechProvider"), settings.text("speechEndpoint"), secret); break;
                    case "remove":
                        discardStoredSpeechCatalog();
                        credentials.removeCredential(settings.text("speechProvider"), settings.text("speechEndpoint")); break;
                    case "test":
                        if (secret == null && speechCredentialError) throw new IllegalStateException("speech_credential_storage_unavailable");
                        testSpeechCredential(secret == null ? speechCredential : secret, reply); return;
                    default: throw new IllegalArgumentException("unknown_voice_action");
                }
                configureSpeech(true, true); refreshSpeechCatalog(true); resumeEnabledSession(); publish(); drain(); reply.done(snapshot());
            } catch (Exception error) { String code = code(error); reply.failed(code, message(code)); }
        });
    }
    private void testSpeechCredential(String secret, Reply reply) {
        if (settings.text("speechEndpoint").isEmpty()) { reply.failed("speech_configuration_required", message("speech_configuration_required")); return; }
        if (secret != null) SpeechCredentialStore.validateCredential(secret);
        if (credentialTestCall != null) credentialTestCall.cancel();
        if (credentialTestReply != null) credentialTestReply.failed("speech_test_replaced", message("speech_test_replaced"));
        credentialTestReply = reply;
        long generation = speechGeneration, revision = settings.revision;
        credentialTestCall = NativeSpeechCatalog.test(settings, secret, (catalog, error) -> handler.post(() -> {
            if (generation != speechGeneration || credentialTestReply != reply) return;
            credentialTestReply = null; credentialTestCall = null;
            if (revision != settings.revision) { reply.failed("settings_revision_conflict", message("settings_revision_conflict")); return; }
            if (error != null) reply.failed(error, message(error)); else reply.done(snapshot());
        }));
    }
    /** Advisory only: callers return immediately; matching in-flight requests share one background refresh. */
    private void refreshSpeechCatalog(boolean force) {
        if (binding == null || speechCredentialError || speechCredential == null || settings.text("speechEndpoint").isEmpty()) return;
        if (catalogCall != null || (!force && catalogCache != null && catalogCache.fresh(System.currentTimeMillis()))) return;
        catalogStatus = "loading"; catalogError = null; publish();
        long generation = ++catalogGeneration;
        final String owner = binding, scope = NativeSpeechCatalogCache.scope(binding, settings, speechCredential);
        catalogCall = NativeSpeechCatalog.fetch(settings, speechCredential, (catalog, error) -> handler.post(() -> {
            if (generation != catalogGeneration || !owner.equals(binding)) return;
            catalogCall = null;
            String resultError = error;
            if (error == null) {
                try {
                    NativeSpeechCatalogCache next = new NativeSpeechCatalogCache(scope, System.currentTimeMillis(), catalog);
                    catalogCache = next; speechCatalog = NativeVoiceJson.copy(next.catalog);
                    try { store.speechCatalog(owner, next); }
                    catch (Exception ignored) { /* An unavailable cache never invalidates successful discovery or voice. */ }
                } catch (IllegalArgumentException invalid) { resultError = "speech_discovery_invalid"; }
            } else if (error.equals("speech_authentication_failed")) {
                speechCatalog = null; catalogCache = null; discardStoredSpeechCatalog();
            }
            // Transport/server/malformed replies preserve choices; explicit authentication rejection revokes them.
            catalogError = resultError; catalogStatus = resultError == null ? "ready" : "error";
            publish();
        }));
    }
    private boolean speechReady() { return !speechCredentialError && settings.configured(speechCredential != null); }
    private NativeSpeechTransport speechTransport() {
        if (!speechReady()) throw new IllegalStateException("speech_configuration_required");
        if (speech == null) speech = new NativeSpeechTransport(settings.speechConfig(speechCredential), SystemClock::elapsedRealtime);
        return speech;
    }
    private static boolean captureSettingsChanged(NativeVoiceSettings previous, NativeVoiceSettings next) {
        if (!Objects.equals(NativeVoiceInput.read(previous.value), NativeVoiceInput.read(next.value))) return true;
        for (String key : new String[] { "speechProvider", "speechEndpoint", "sttModel", "recognitionStartTimeoutMs", "recognitionCompletionTimeoutMs",
            "recognitionEndSilenceMs", "recognitionResultTimeoutMs", "longDictationTimeoutMs" })
            if (!Objects.equals(previous.value.opt(key), next.value.opt(key))) return true;
        return false;
    }
    private void clearEarlySession() {
        earlyToken = null;
        if (interestCall != null) interestCall.cancel();
        interestCall = null;
    }
    private void updateEarlyInterest() {
        boolean enabled = earlyEnabled();
        if (!enabled) {
            for (NativeEarlyReply reply : new ArrayList<>(earlyReplies.values())) retireOpening(reply, false);
        }
        if (voiceStreamId == null || earlyInterest.enabled == enabled) return;
        if (earlyInterest.revision >= NativeEarlyReplyPreferences.MAX_REVISION) { connectEvents(); return; }
        earlyInterest.update(enabled); sendEarlyInterest();
    }
    private void sendEarlyInterest() {
        if (earlyToken == null || voiceStreamId == null || interestCall != null || !earlyInterest.needsUpdate()) return;
        final long streamOwner = streamGeneration, revision = earlyInterest.nextRevision();
        interestCall = http.setEarlyInterest(origin, credential, csrf, voiceStreamId, earlyToken, revision, earlyInterest.nextEnabled(),
            (status, response, error) -> handler.post(() -> {
                if (streamOwner != streamGeneration) return;
                interestCall = null;
                if (status == 204) { earlyInterest.acknowledge(revision); sendEarlyInterest(); return; }
                if (authenticationLost(status, connectionGeneration)) return;
                if (status == 0 || status >= 500 || status == 408 || status == 429)
                    handler.postDelayed(() -> { if (streamOwner == streamGeneration) sendEarlyInterest(); }, 2000);
                else streamFailed("notification_connection_lost");
            }));
    }
    private boolean earlyEligible(NativeVoiceQueue.Item opening) {
        if (!earlyEnabled() || !speechReady() || !eligible(opening)) return false;
        if ("none".equals(policy.optJSONObject("delivery").optJSONObject(opening.event).optString("voice"))) return false;
        if (opening.progress()) return true;
        JSONArray phases = policy.optJSONArray("assistantResultPhases");
        for (int i = 0; i < phases.length(); i++) if ("final".equals(phases.optString(i))) return true;
        return false;
    }
    private void receiveEarly(JSONObject value) {
        NativeEarlyReply existing = earlyReplies.get(value.optString("replyId"));
        if (existing != null && !Objects.equals(existing.reservation, voiceStreamId)) return;
        long now = earlyClock.getAsLong();
        try {
            NativeEarlyReply.Frame frame = new NativeEarlyReply.Frame(value);
            if (existing == null) {
                if (!frame.kind.equals("begin") || earlyToken == null || earlyInterest.owesDisable() || earlyReplies.size() >= NativeVoiceQueue.RETAINED_IDS) return;
                NativeEarlyReply reply = new NativeEarlyReply(frame, now);
                NativeVoiceQueue.Item opening = new NativeVoiceQueue.Item(reply);
                if (!earlyEligible(opening) || !queue.addOpening(opening)) return;
                trace(NativeVoiceDiagnostics.Event.EARLY_BEGIN, reply.id, opening.event, -1, null);
                reply.reservation = voiceStreamId; earlyReplies.put(reply.id, reply);
                scheduleEarlyDeadline(); publish(); drain(); return;
            }
            if (!existing.owns(frame)) { retireOpening(existing, false); return; }
            if (frame.kind.equals("cancel") && frame.reason.equals("publication_suppressed")) {
                // A skipped or yielded reply may have ignored intervening frames. Its terminal will never arrive.
                if (!existing.detached) existing.accept(frame, now);
                trace(NativeVoiceDiagnostics.Event.EARLY_CANCEL, existing.id, existing.event, -1, frame.reason);
                boolean alreadyDraining = active != null && active.notification != null &&
                    active.notification.early == existing && active.releaseAfterDrain;
                retireOpening(existing, alreadyDraining); earlyReplies.remove(existing.id); return;
            }
            if (expired(existing, now)) { retireOpening(existing, false); return; }
            if (!existing.accept(frame, now)) return;
            existing.waitingInQueue = false;
            trace(frame.kind.equals("yield") ? NativeVoiceDiagnostics.Event.EARLY_YIELD : frame.kind.equals("cancel") ?
                NativeVoiceDiagnostics.Event.EARLY_CANCEL : NativeVoiceDiagnostics.Event.EARLY_APPEND, existing.id, existing.event, -1, frame.reason);
            if (frame.kind.equals("cancel")) { retireOpening(existing, frame.reason.equals("superseded")); return; }
            if (!queue.accountOpening(existing)) return;
            if (active != null && active.notification != null && active.notification.early == existing && active.inputContextRequest == null) {
                if (active.ttsId == null) speakChunk(active); else prefetch(active);
            } else drain();
            scheduleEarlyDeadline(); publish();
        } catch (IllegalArgumentException malformed) {
            if (existing != null) retireOpening(existing, false);
            traceFrame(NativeVoiceDiagnostics.Event.DROPPED, value, "invalid_notification_frame");
        }
    }
    /** Release only the live position. The terminal receipt remains independent until successful delivery. */
    private void retireOpening(NativeEarlyReply reply, boolean drainSubmitted) {
        if (reply.detached) return;
        if (active != null && active.notification != null && active.notification.opening() && active.notification.early == reply) {
            discardStaged(active);
            noteSubmitted(active);
            if (drainSubmitted && active.ttsId != null && active.outputSubmitted) {
                active.releaseAfterDrain = true; return;
            }
            if (active.resume != null) {
                if (active.speechRequest != null) active.speechRequest.cancel();
                finishItem(active);
                return;
            }
            cancelActive(false, "early_reply_released", false, false);
        } else { queue.removeOpening(reply); reply.detach(); }
        publish(); handler.post(this::drain);
    }
    private boolean waitingForText(NativeEarlyReply reply) {
        return reply.waitingInQueue || active != null && active.id.equals(reply.id) && phase.equals("waiting_for_reply_text");
    }
    private boolean expired(NativeEarlyReply reply, long now) {
        if (reply.detached) return false;
        if (now - reply.opened >= NativeEarlyReply.MAX_LIFETIME) return true;
        return waitingForText(reply) &&
            (now - reply.lastSpan >= NativeEarlyReply.MAX_WAIT ||
                reply.urgentSince >= 0 && now - reply.urgentSince >= NativeEarlyReply.URGENT_WAIT);
    }
    private void scheduleEarlyDeadline() {
        handler.removeCallbacks(earlyDeadline);
        long now = earlyClock.getAsLong(), next = Long.MAX_VALUE;
        for (NativeEarlyReply reply : earlyReplies.values()) if (!reply.detached) {
            next = Math.min(next, reply.opened + NativeEarlyReply.MAX_LIFETIME);
            boolean waiting = waitingForText(reply);
            if (waiting) next = Math.min(next, reply.lastSpan + NativeEarlyReply.MAX_WAIT);
            if (waiting && queue.urgentPending()) {
                if (reply.urgentSince < 0) reply.urgentSince = now;
                next = Math.min(next, reply.urgentSince + NativeEarlyReply.URGENT_WAIT);
            } else reply.urgentSince = -1;
        }
        if (next != Long.MAX_VALUE) handler.postDelayed(earlyDeadline, Math.max(1, next-now));
    }
    void deviceAwake() { handler.post(() -> { realtime.checkLease(); expireEarlyReplies(); }); }
    private void expireEarlyReplies() {
        long now = earlyClock.getAsLong();
        for (NativeEarlyReply reply : new ArrayList<>(earlyReplies.values())) if (expired(reply, now)) retireOpening(reply, false);
        scheduleEarlyDeadline();
    }
    private boolean sealEarly(NativeEarlyReply reply, NativeVoiceQueue.Item terminal) {
        earlyReplies.remove(reply.id);
        if (terminal.hasPlaybackOverride() || !reply.matchesNotice(terminal) ||
            active != null && active.firstUpdate != null && active.notification != null && active.notification.early == reply &&
                !active.firstUpdate.matches(terminal)) { retireOpening(reply, false); return false; }
        trace(NativeVoiceDiagnostics.Event.EARLY_SEALED, reply.id, terminal.event, -1, null);
        if (reply.continuousFollowUp) { terminal.followUp = false; terminal.followUpCancelled = true; }
        if (clientSuppressesFollowup(terminal)) terminal.followUp = false;
        if (reply.skipped || !eligible(terminal) || terminal.speech.isEmpty() && !terminal.followUp) {
            retireOpening(reply, false); queue.remember(terminal.id); clientReplyDrained(terminal.id); publish(); return true;
        }
        terminal.early = reply;
        if (active != null && active.notification != null && active.notification.opening() && active.notification.early == reply) {
            Active item = active;
            noteSubmitted(item);
            boolean keepCurrent = reply.agreesWith(item.earlyPart, terminal);
            if (!keepCurrent || !reply.agreesWith(item.stagedPart, terminal)) discardStaged(item);
            if (item.ttsId != null && !keepCurrent) {
                if (item.speechRequest != null) item.speechRequest.cancel();
                clearSpeechTimeout(item); audio.stop(); item.speechRequest = null; item.ttsId = null; item.earlyPart = null;
            }
            cancelInputContext(item);
            item.notification = terminal; item.followUp = terminal.followUp; item.releaseAfterDrain = false;
            item.terminalValidationNeeded = true;
            item.targetId = terminal.targetId();
            item.targetTitle = Objects.equals(item.targetId, item.noticeThread) ? terminal.threadTitle : null;
            queue.remember(terminal.id);
            if (item.ttsId == null && item.inputContextRequest == null) speakChunk(item);
        } else {
            reply.detach();
            if (!queue.sealPending(terminal)) queue.add(terminal);
            drain();
        }
        scheduleEarlyDeadline(); publish(); return true;
    }
    private int speechTextLimit() {
        return NativeSpeechCatalog.textLimit(speechCatalog, settings.text("ttsModel"), settings.number("speechTextLimit"));
    }
    private void connectEvents() {
        if (!sessionStarted || binding == null) return;
        closeEvents(); final long generation = ++streamGeneration;
        trace(NativeVoiceDiagnostics.Event.STREAM_CONNECTING, null, null, -1, null);
        voiceStreamId = UUID.randomUUID().toString();
        openedInterestRevision = earlyPreferences.revision;
        earlyInterest.open(openedInterestRevision, earlyEnabled());
        stream = http.events(origin, credential, voiceStreamId, earlyInterest.enabled, earlyInterest.revision, new NativeVoiceHttp.Stream() {
            public void live() { handler.post(() -> streamLive(generation)); }
            public void frame(String event, JSONObject value) { handler.post(() -> { if (generation == streamGeneration && sessionStarted) receive(event, value); }); }
            public void closed(String code) { handler.post(() -> { if (generation == streamGeneration && sessionStarted) streamFailed(code); }); }
        });
    }
    private void streamLive(long generation) {
        if (generation != streamGeneration || !sessionStarted) return;
        trace(NativeVoiceDiagnostics.Event.STREAM_LIVE, null, null, -1, null);
        if (policyKnown) return;
        handler.postDelayed(() -> { if (generation == streamGeneration && sessionStarted && !policyKnown) streamFailed("notification_policy_missing"); }, POLICY_AFTER_LIVE_MS);
    }
    private void streamFailed(String code) {
        trace(NativeVoiceDiagnostics.Event.STREAM_LOST, null, null, -1, code);
        clearEarlySession();
        Call old = stream;
        stream = null; voiceStreamId = null; policyKnown = false; policy = null; policyGeneration = -1; streamGeneration++;
        if (old != null) old.cancel();
        cancelAutomatic("notification_connection_lost");
        if (code.equals("unauthorized")) { disconnect(true); report("authentication_required"); return; }
        streamFailures++;
        // Persistent rejection or a stream without policy is surfaced once per failure streak; readiness shows the rest.
        if (!streamFailureReported && (code.equals("stream_rejected") || code.equals("notification_policy_missing"))) {
            streamFailureReported = true; report(code.equals("stream_rejected") ? "notification_stream_rejected" : "notification_policy_unavailable");
        }
        publish(); final long current = streamGeneration;
        handler.postDelayed(() -> { if (current == streamGeneration && sessionStarted) connectEvents(); }, backoff(streamFailures));
    }
    private void closeEvents() {
        clearEarlySession();
        streamGeneration++; if (stream != null) stream.cancel(); stream = null; voiceStreamId = null;
        policyKnown = false; policy = null; policyGeneration = -1;
        // Deliberately closed streams (service detach or replacement) lose live tail entitlement too.
        for (NativeEarlyReply reply : new ArrayList<>(earlyReplies.values())) retireOpening(reply, false);
        handler.post(this::drain);
    }
    private void receive(String event, JSONObject value) {
        try {
            if (event.equals("notification_policy")) {
                NativeVoiceJson.keys(value, "generation", "settings");
                long generation = NativeVoiceJson.integer(value, "generation", 0, Long.MAX_VALUE);
                if (generation < policyGeneration) return;
                JSONObject next = NativeVoiceJson.requiredObject(value, "settings");
                NativeVoiceProtocol.validatePolicy(next);
                boolean established = !policyKnown;
                if (!policyKnown || generation != policyGeneration) cancelAutomatic("notification_policy_changed");
                policy = NativeVoiceJson.copy(next); policyGeneration = generation; policyKnown = true;
                streamFailures = 0; streamFailureReported = false;
                trace(NativeVoiceDiagnostics.Event.POLICY_RECEIVED, null, null, -1, null); publish();
                // Re-established Sedes connectivity is the moment an uncertain receipt may have become readable.
                if (established) recoverOutstanding();
                return;
            }
            if (event.equals(NativeVoiceSse.PLAYBACK_CHANGED)) {
                NativeVoiceJson.keys(value, "threadId", "revision");
                NativeVoiceJson.integer(value, "revision", 0, NativeVoiceJson.MAX_SAFE_INTEGER);
                if (!value.has("threadId")) throw new IllegalArgumentException("invalid_threadId");
                playbackChanged(value.isNull("threadId") ? null : NativeVoiceProtocol.uuid(value, "threadId"));
                return;
            }
            if (event.equals(NativeVoiceSse.PROGRESS_PARKED)) {
                NativeVoiceJson.keys(value, "threadId", "progressParkRevision");
                String threadId = NativeVoiceProtocol.uuid(value, "threadId");
                long revision = NativeVoiceJson.integer(value, "progressParkRevision", 1, NativeVoiceJson.MAX_SAFE_INTEGER);
                skipParkedProgress(threadId, revision);
                return;
            }
            if (event.equals(NativeVoiceSse.EARLY_SESSION)) {
                NativeVoiceEarlyFrames.session(value, voiceStreamId);
                if (value.optLong("revision") != openedInterestRevision) throw new IllegalArgumentException("invalid_early_session");
                earlyToken = value.optString("token"); sendEarlyInterest();
                return;
            }
            if (event.equals(NativeVoiceSse.EARLY_REPLY)) { receiveEarly(value); return; }
            traceFrame(NativeVoiceDiagnostics.Event.RECEIVED, value, null);
            NativeVoiceQueue.Item item = new NativeVoiceQueue.Item(value, settings);
            NativeEarlyReply early = earlyReplies.get(item.id);
            // A suppressed opening may still be draining submitted audio when a reclassified notice arrives.
            if (early == null && active != null && active.id.equals(item.id) && active.notification != null && active.notification.opening())
                early = active.notification.early;
            if (early != null && early.thread.equals(item.threadId) && early.turn.equals(clientTurn(item))) {
                if (sealEarly(early, item)) return;
            }
            if (active != null && active.id.equals(item.id)) { traceItem(NativeVoiceDiagnostics.Event.DROPPED, item, "duplicate"); return; }
            if (clientSuppressesFollowup(item)) item.followUp = false;
            boolean sourceControlPending = item.summary() && clientActions.suppresses(item.threadId, clientTurn(item), System.currentTimeMillis());
            boolean eligible = !sourceControlPending && eligible(item);
            if (!eligible) {
                if (queue.remember(item.id)) queue.drop("ineligible");
                traceItem(NativeVoiceDiagnostics.Event.DROPPED, item, "ineligible");
                clientReplyDrained(item.id); publish(); return;
            }
            if (item.speech.isEmpty() && !item.followUp) {
                if (!queue.remember(item.id)) return;
                traceItem(NativeVoiceDiagnostics.Event.DROPPED, item, "empty_speech");
                // Release an existing Hands-free wait without enqueueing a silent playback interaction.
                if (awaitsCompletion(item)) {
                    active.silentCompletionTurn = item.turnId();
                    if (waitingForUpdate()) drain();
                }
                clientReplyDrained(item.id); return;
            }
            queue.add(item); scheduleEarlyDeadline(); publish(); drain();
        } catch (Exception error) {
            boolean invalidPolicy = event.equals("notification_policy");
            if (invalidPolicy) { policyKnown = false; policy = null; cancelAutomatic("invalid_notification_policy"); }
            traceFrame(NativeVoiceDiagnostics.Event.DROPPED, value, "invalid_notification_frame");
            report("invalid_notification_frame");
            // A rejected reply can never drain. Retire this stream's barriers and reconnect instead of waiting forever.
            if (!invalidPolicy) streamFailed("invalid_notification_frame");
        }
    }
    private void playbackChanged(String threadId) {
        if (threadId != null) {
            for (NativeEarlyReply reply : new ArrayList<>(earlyReplies.values())) {
                if (threadId.equals(reply.thread)) {
                    retireOpening(reply, false);
                    earlyReplies.remove(reply.id);
                }
            }
        }
        queue.discardPlayback(threadId);
        if (active != null && active.notification != null && active.notification.playbackChanged(threadId) && !speechIndependent(active)) {
            // A recording with its own captured audio belongs to the user. A pending automatic start can still be revoked.
            if (active.recordingId == null) cancelPresentation("settings_changed");
            else if (phase.equals("arming") && captureOwner != active && !active.captureEnded)
                abortBeforeAudio(active, "ineligible", false, false);
        }
        scheduleEarlyDeadline(); publish(); handler.post(this::drain);
    }
    private void skipParkedProgress(String threadId, long revision) {
        queue.skipParkedProgress(threadId, revision);
        earlyReplies.values().removeIf(reply -> reply.event.equals("turn.progress") &&
            reply.thread.equals(threadId) && reply.progressParkRevision < revision);
        if (waitingForUpdate() && threadId.equals(active.targetId)) finishItem(active);
        else if (active != null && active.notification != null && active.notification.predatesPark(threadId, revision)) skip();
        else publish();
    }
    /** Input has no audible context. A silent completion belongs only to the current visit. */
    private void retireUnseenInputRequests() {
        if (!settings.mode().equals("input")) return;
        queue.discardAutomaticExcept(visibleThread(), "ineligible");
        // Keep listening by default can adopt the journal before the mic is opened.
        // A capture already in progress, including its eventual send, keeps its destination.
        if (active != null && active.notification != null && (active.automatic || active.automaticStart) &&
            (phase.equals("validating") || phase.equals("arming") && captureOwner != active) &&
            !viewingTarget(active.notification)) {
            // Cancellation can publish an idle snapshot before foreground() finishes.
            retainVoiceTarget(visibleThread(), foregroundTitle);
            cancelPresentation("ineligible");
        }
    }
    private String visibleThread() { return nativeVisible && foregroundVisible ? foregroundThread : null; }
    private boolean viewingTarget(NativeVoiceQueue.Item item) {
        String thread = visibleThread();
        return thread != null && thread.equals(item.targetId());
    }
    private boolean eligible(NativeVoiceQueue.Item item) {
        return policyAllows(item) && (!settings.mode().equals("input") || viewingTarget(item));
    }
    private boolean policyAllows(NativeVoiceQueue.Item item) {
        if (!sessionStarted || !settings.active() || !policyKnown || policy == null || !policy.optBoolean("enabled") ||
            policy.optBoolean("silenced") || item.policyGeneration != policyGeneration) return false;
        if (settings.flag("ignoreOtherDevices") && item.event.startsWith("turn.") && item.origin != null && !item.origin.equals(originId)) return false;
        if (settings.flag("onlyVoiceThread")) {
            String pinned = settings.text("voiceThreadId");
            String target = item.targetId() == null ? item.threadId : item.targetId();
            if (pinned == null || !pinned.equals(target)) return false;
        }
        return true;
    }
    private void cancelAutomatic(String reason) {
        queue.clearAutomatic(reason);
        if (waitingForUpdate()) { finishItem(active); return; }
        // A finalized transcript or already submitted message keeps its own admission semantics, as when settings change.
        if (active != null && (active.automatic || active.automaticStart && waitingBeforeAudio(active)) && !speechIndependent(active) && !phase.equals("submitting")) cancelPresentation(reason);
        // Pending replays survive; resume them once the caller has settled its state (an unauthorized stream disconnects first).
        handler.post(this::drain);
    }
    private void drain() {
        if (composerSubmissionPlaybackBlocked()) return;
        if (active != null && active.firstUpdate != null) {
            if (waitingForUpdate() && conversationalListening()) { finishItem(active); return; }
            if (!NativeVoiceFirstUpdate.enabled(settings, policy, active.firstUpdate.threadId)) {
                expireFirstUpdate(active.firstUpdate); return;
            }
            if (!waitingForUpdate()) return;
            NativeVoiceQueue.Item matching = queue.takeFirstUpdate(active.firstUpdate);
            if (matching != null) {
                if (!startPlayback(matching, active.resume, active.firstUpdate)) finishItem(active);
            } else if (active.silentCompletionTurn != null) {
                closeSummaryListen(active.targetId, active.silentCompletionTurn, null);
                finishItem(active);
            }
            return;
        }
        if (active != null) { yieldSilentRearm(active); return; }
        if (!sessionStarted || !speechReady() || binding == null || blockingDictation()) return;
        applyClientActions();
        if (active != null) return;
        NativeVoiceQueue.Item item;
        while ((item = nextPlayback(false)) != null) {
            if (startPlayback(item, null, null)) return;
        }
        phase = "idle"; publish();
    }
    /** Preview on the owner thread, outside captureLock. The queue position is only
     * consumed once the mic has actually yielded, never while waiting for more words. */
    private NativeVoiceQueue.Item nextPlayback(boolean audibleOnly) {
        NativeVoiceQueue.Item item;
        while ((item = queue.peek(audibleOnly)) != null) {
            // Notification filters and policy govern automatic items only; a replay is the user's explicit request.
            if (item.automatic && !eligible(item)) {
                queue.remove(item); queue.drop("ineligible"); queueEvent(NativeVoiceDiagnostics.Event.DROPPED, item, "ineligible");
                continue;
            }
            if (audibleOnly && item.opening()) {
                NativeEarlyReply reply = item.early;
                if (earlyEligible(item) && !expired(reply, earlyClock.getAsLong())) {
                    reply.freeze(earlyPreferences.mode, settings, speechTextLimit());
                    try {
                        if (reply.next(null) != null) return item;
                        if (!reply.yielded()) {
                            reply.waitingInQueue = true;
                            scheduleEarlyDeadline();
                            return null;
                        }
                    } catch (IllegalArgumentException mismatch) { /* Use the authoritative terminal. */ }
                }
                queue.remove(item); reply.detach(); publish();
                continue;
            }
            // A terminal can seal a parked stream after its last words have drained.
            // Complete it in place without briefly shutting off an open microphone.
            // A switch tied to this turn still needs validatePlayback to reject stale input.
            if (audibleOnly && item.early != null &&
                (item.progress() || !clientActions.suppresses(item.threadId, clientTurn(item), System.currentTimeMillis())) &&
                NativeSpeechText.isBlank(item.early.terminal(item, settings, lastOutputOwner))) {
                queue.remove(item); queue.completed(item.id);
                if (item.event.equals("turn.completed")) closeSummaryListen(item);
                clientActions.drained(item.id);
                // A newly released client action must not change the owner during preview.
                handler.post(this::applyClientActions);
                publish(); continue;
            }
            return item;
        }
        return null;
    }
    private boolean interruptsEnabled() {
        return settings.mode().equals("speak") && settings.flag("interruptByVoice") && settings.number("ttsGain") > 0;
    }
    private boolean conversationalListening() {
        return interruptsEnabled() && !settings.flag("keepListeningByDefault");
    }
    private void yieldSilentRearm(Active item) {
        if (queue.size() == 0 || !item.continuous || item.listenOrigin == ListenOrigin.EXPLICIT ||
            item.resume != null || item.monitorId != null || item.interrupted() || !conversationalListening()) return;
        if (!phase.equals("validating") && !phase.equals("arming") && !phase.equals("listening")) return;
        if (item.navigation != null || item.recordingMutationPending || item.adopted || item.defaultHeld ||
            item.blankRetryOf != null || item.recordingStart != null || blockingDictation() || !canListen()) return;
        if (item.capturePolicy != null && item.capturePolicy.sawSpeech()) return;
        NativeVoiceQueue.Item playback = nextPlayback(true);
        if (playback == null) return;
        synchronized (item.captureLock) {
            // Compete with the actual PCM callback, not its later UI snapshot. Once speech
            // wins even a long pause belongs to this recording until it finishes.
            if (item.captureStopping || item.endpointReached || item.capturePolicy != null && item.capturePolicy.sawSpeech() ||
                item.record != null && !blank(item.record.text)) return;
            item.captureStopping = true;
        }
        ContinuousTarget target = new ContinuousTarget(item.targetId, item.targetTitle, item.listenInputRevision, false, item.speechOnlyLoop);
        cancelActive(false, "stopped", false);
        if (!startPlayback(playback, target, null)) startContinuousRecording(target, ListenOrigin.AFTER_PLAYBACK, null, null);
    }
    private boolean startPlayback(NativeVoiceQueue.Item item, ContinuousTarget resume, NativeVoiceFirstUpdate update) {
        if (update == null) queue.remove(item);
        if (item.opening()) item.early.waitingInQueue = false;
        traceItem(NativeVoiceDiagnostics.Event.DEQUEUED, item, null);
        Active playback;
        try { playback = new Active(item, speechTextLimit()); }
        catch (IllegalArgumentException unsplittable) {
            queueEvent(NativeVoiceDiagnostics.Event.DROPPED, item, "speech_invalid_input");
            report("speech_invalid_input"); return false;
        }
        if (resume != null) {
            playback.resume = resume;
            playback.speechOnlyLoop = resume.speechOnly;
            playback.listenOrigin = update == null ? ListenOrigin.AFTER_PLAYBACK : ListenOrigin.AFTER_SEND;
            playback.firstUpdate = update;
            playback.continuous = true;
            playback.followUp = false;
            playback.frozenComposerGeneration = connectionGeneration;
            if (item.opening()) item.early.continuousFollowUp = true;
            if (item.event.equals("turn.completed")) closeSummaryListen(item);
        }
        activate(playback);
        if (!item.opening() && item.early == null && playback.chunks.isEmpty()) afterSpeech(playback);
        else if (item.hasInputRevision()) validatePlayback(playback);
        else speakChunk(playback);
        publish(); return true;
    }
    /** Provisional items need current park authority. Answers retain advisory input freshness. */
    private void validatePlayback(Active item) {
        phase = "synthesizing"; publish();
        final long generation = connectionGeneration;
        NativeVoiceQueue.Item validating = item.notification;
        item.inputContextRequest = http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(item.noticeThread) + "/input-context", null,
            (status, value, failure) -> handler.post(() -> {
                if (active != item || item.stopped || generation != connectionGeneration || validating != item.notification) return;
                item.inputContextRequest = null;
                if (authenticationLost(status, generation)) return;
                if (!eligible(item.notification)) { finishItem(item); return; }
                if (status == 404) { skipAutomaticItem(item, "target_unavailable"); return; }
                if (status == 200) {
                    if (value == null || !item.noticeThread.equals(value.optString("threadId"))) { failPlayback(item, "invalid_input_context"); return; }
                    try {
                        NativeVoiceProtocol.inputContext(value);
                        if (item.firstUpdate != null && !item.firstUpdate.current(validating, value)) { skip(); return; }
                        if (!validating.summarySourceCurrent(value)) { skipAutomaticItem(item, "superseded_by_input"); return; }
                        if (!validating.progressPermitted(value)) { skip(); return; }
                        if (item.notification.supersededByInput(value)) { skipAutomaticItem(item, "superseded_by_input"); return; }
                    } catch (IllegalArgumentException invalid) { failPlayback(item, "invalid_input_context"); return; }
                }
                else if (validating.summary()) { skipAutomaticItem(item, "target_unavailable"); return; }
                else if (validating.progress() || item.firstUpdate != null) { skip(); return; }
                else if (status != 0 && status < 500 && status != 408 && status != 425 && status != 429) { failPlayback(item, "target_unavailable"); return; }
                speakChunk(item);
            }));
    }
    /** Retire the source action before drain bookkeeping can release a delayed switch or listen. */
    private void skipAutomaticItem(Active item, String reason) {
        queue.drop(reason); traceActive(NativeVoiceDiagnostics.Event.DROPPED, item, reason);
        discardNoticeActions(item.notification);
        if (item.recordingId != null) abortBeforeAudio(item, reason, false, false);
        else finishItem(item);
    }
    private void speakChunk(Active item) {
        if (active != item || item.stopped) return;
        if (item.terminalValidationNeeded) {
            item.terminalValidationNeeded = false; validatePlayback(item); return;
        }
        NativeVoiceQueue.Item notice = item.notification;
        NativeEarlyReply reply = notice == null ? null : notice.early;
        if (item.stagedId != null) {
            // Only promote a live preview after the terminal freshness check and the preceding physical drain.
            boolean sealedPreview = !notice.opening() && item.stagedPart != null;
            if ((!sealedPreview || reply.startsWithStaged(item.stagedPart, notice, settings, lastOutputOwner)) && promoteStaged(item)) return;
            discardStaged(item);
            if (!sealedPreview) {
                if (notice.opening()) retireOpening(reply, false); else failPlayback(item, "playback_failed");
                return;
            }
            // A changed presentation or failed early spool gets its ordinary terminal attempt below.
        }
        String text;
        if (notice != null && notice.opening()) {
            if (item.releaseAfterDrain || expired(reply, earlyClock.getAsLong()) || !earlyEligible(notice)) {
                retireOpening(reply, false); return;
            }
            reply.freeze(earlyPreferences.mode, settings, speechTextLimit());
            try { item.earlyPart = reply.next(null); }
            catch (IllegalArgumentException mismatch) { retireOpening(reply, false); return; }
            if (item.earlyPart == null) {
                if (reply.yielded()) { retireOpening(reply, false); return; }
                if (item.resume != null && item.firstUpdate == null) {
                    // During a gap in a streamed reply, listen until the next group of
                    // sentences is ready. Keep the drained prefix and its FIFO position.
                    if (queue.returnOpening(notice)) item.notification = null;
                    finishItem(item);
                    return;
                }
                if (!phase.equals("waiting_for_reply_text")) traceActive(NativeVoiceDiagnostics.Event.EARLY_WAITING, item, null);
                phase = "waiting_for_reply_text"; scheduleEarlyDeadline(); publish(); return;
            }
            reply.requested(); text = item.earlyPart.text;
        } else {
            if (reply != null && !item.terminalPrepared) {
                item.chunks.clear(); item.chunk = 0;
                try { item.chunks.addAll(NativeVoiceQueue.chunks(reply.terminal(notice, settings, lastOutputOwner), item.speechLimit)); }
                catch (IllegalArgumentException unsplittable) { failPlayback(item, "speech_invalid_input"); return; }
                item.listenBodyChunk = notice.listenBodyChunk(item.chunks);
                item.responseBodyDrained = false;
                item.terminalPrepared = true;
            }
            while (item.chunk < item.chunks.size() && NativeSpeechText.isBlank(item.chunks.get(item.chunk))) item.chunk++;
            if (item.chunk >= item.chunks.size()) { afterSpeech(item); return; }
            text = item.chunks.get(item.chunk);
        }
        if (!speechReady()) { failActive("speech_configuration_required"); return; }
        if (!item.playbackTargetAccepted) {
            item.playbackTargetAccepted = true;
            retainVoiceTarget(item.noticeThread, item.noticeTitle);
        }
        String request = UUID.randomUUID().toString();
        item.ttsId = request; item.lastAudioId = request; item.outputSubmitted = false;
        phase = "synthesizing";
        traceActive(NativeVoiceDiagnostics.Event.SYNTHESIS_STARTED, item, null);
        audio.begin(request, interruptionSettings(item), canContinueMonitor(item)); publish();
        item.speechRequest = requestSpeech(item, request, text);
    }
    private NativeSpeechTransport.Request requestSpeech(Active item, String request, String text) {
        NativeSpeechTransport.Request call = speechTransport().speak(request, text, new NativeSpeechTransport.SpeechListener() {
            public void started(String id) {}
            // The spool checks request ownership under its lock. Keep PCM out of the runtime's control mailbox.
            public void pcm(String id, int sampleRate, byte[] bytes) { audio.pcm(id, sampleRate, bytes); }
            public void completed(String id) { handler.post(() -> {
                if (active != item || item.stopped) return;
                if (id.equals(item.ttsId)) { item.speechRequest = null; audio.end(id); prefetch(item); }
                else if (id.equals(item.stagedId)) { item.stagedRequest = null; audio.end(id); }
            }); }
            public void failed(String id, NativeSpeechTransport.Failure failure) { speechFailed(id, failure.code); }
        });
        Runnable timeout = () -> {
            if (active == item && (request.equals(item.ttsId) || request.equals(item.stagedId))) speechFailed(request, "speech_timeout");
        };
        if (request.equals(item.stagedId)) item.stagedTimeout = timeout; else item.speechTimeout = timeout;
        handler.postDelayed(timeout, NativeVoiceAudio.MAX_STREAM_DURATION_MS + 60000);
        return call;
    }
    private void prefetch(Active item) {
        if (item.notification == null || item.notification.early == null || item.speechRequest != null ||
            item.ttsId == null || item.stagedId != null || item.releaseAfterDrain || item.failureAfterDrain != null || item.stopped) return;
        NativeEarlyReply.Part part = null;
        String text;
        if (item.notification.opening()) {
            NativeEarlyReply reply = item.notification.early;
            if (expired(reply, earlyClock.getAsLong())) { retireOpening(reply, false); return; }
            try { part = reply.next(item.earlyPart); }
            catch (IllegalArgumentException mismatch) { retireOpening(reply, true); return; }
            if (part == null) return;
            text = part.text;
        } else {
            if (!item.terminalPrepared || item.chunk + 1 >= item.chunks.size()) return;
            text = item.chunks.get(item.chunk + 1);
            if (NativeSpeechText.isBlank(text)) return;
        }
        String request = UUID.randomUUID().toString();
        if (!audio.stage(request)) return;
        traceActive(NativeVoiceDiagnostics.Event.EARLY_PREFETCHED, item, null);
        item.stagedId = request; item.stagedPart = part;
        item.stagedRequest = requestSpeech(item, request, text);
    }
    private void clearSpeechTimeout(Active item) {
        if (item.speechTimeout != null) handler.removeCallbacks(item.speechTimeout);
        item.speechTimeout = null;
    }
    private void discardStaged(Active item) {
        if (item.stagedTimeout != null) handler.removeCallbacks(item.stagedTimeout);
        item.stagedTimeout = null;
        if (item.stagedId != null) audio.discardStaged(item.stagedId);
        if (item.stagedRequest != null) item.stagedRequest.cancel();
        item.stagedId = null; item.stagedRequest = null; item.stagedPart = null;
    }
    private void advanceSpeech(Active item) {
        clearSpeechTimeout(item); noteSubmitted(item);
        NativeVoiceQueue.Item notice = item.notification;
        if (item.earlyPart != null && notice != null) {
            notice.early.drained(item.earlyPart); item.earlyPart = null;
        }
        if (item.firstUpdate != null && item.outputSubmitted) item.firstUpdate.started = true;
        if (item.outputSubmitted && item.chunk == item.listenBodyChunk) item.responseBodyDrained = true;
        item.ttsId = null; item.chunk++; item.outputSubmitted = false;
        if (item.failureAfterDrain != null) {
            String failure = item.failureAfterDrain; item.failureAfterDrain = null;
            if (failure.equals("empty_pcm_stream")) { item.chunk++; speakChunk(item); }
            else failPlayback(item, failure);
            return;
        }
        if (notice != null && notice.opening() &&
            (item.releaseAfterDrain || expired(notice.early, earlyClock.getAsLong()))) { retireOpening(notice.early, false); return; }
        speakChunk(item);
    }
    private boolean promoteStaged(Active item) {
        if (!audio.promote(item.stagedId, interruptionSettings(item), canContinueMonitor(item))) return false;
        traceActive(NativeVoiceDiagnostics.Event.EARLY_PROMOTED, item, null);
        item.speechTimeout = item.stagedTimeout; item.stagedTimeout = null;
        item.ttsId = item.stagedId; item.lastAudioId = item.ttsId;
        item.speechRequest = item.stagedRequest; item.earlyPart = item.stagedPart;
        item.stagedId = null; item.stagedRequest = null; item.stagedPart = null;
        phase = "synthesizing"; publish(); prefetch(item); return true;
    }
    private void afterSpeech(Active item) {
        if (active != item || item.stopped) return;
        item.ttsId = null;
        // Continuous dictation already owns a fresh manual listen, including when Auto-listen is off.
        if (item.resume != null) { finishItem(item); return; }
        // An accepted exact destination has priority over an unrelated playback's automatic microphone prompt.
        if (clientActions.hasListen(System.currentTimeMillis())) { finishItem(item); return; }
        if (item.replay != null) {
            // Replay is an explicit request. Its optional listen uses current manual-input readiness,
            // independently of notification policy and the ended turn whose text was read aloud.
            if (!settings.flag("autoListen") || !canListen()) { finishItem(item); return; }
            item.targetId = item.replay.threadId; item.targetTitle = item.replay.threadTitle;
            item.replayListening = true;
            validateTarget(item, false); return;
        }
        if (clientSuppressesFollowup(item.notification)) { finishItem(item); return; }
        if (!item.followUp || !settings.flag("autoListen") || item.notification == null || !eligible(item.notification) ||
            !item.notification.followupModePermits(settings) || item.notification.requiresBodyDrain() && !item.responseBodyDrained ||
            (settings.mode().equals("input") && !item.event.equals("turn.completed"))) { finishItem(item); return; }
        validateTarget(item, true);
    }
    private void validateTarget(Active item, boolean automatic) {
        validateTarget(item, automatic, true);
    }
    private boolean clientVoiceStartCurrent(Active item) {
        if (!item.clientListenStart) return true;
        if (item.clientVoiceExpiresAt <= System.currentTimeMillis()) {
            cancelActive(false, "expired"); drain(); return false;
        }
        if (!canListen()) { failActive("voice_not_ready"); return false; }
        return true;
    }
    /** Hiding since acceptance permanently removes navigation, without removing the explicit listen. */
    private void navigateClientListen(Active item) {
        NativeClientActionQueue.Action action = item.clientAction;
        if (action == null || item.clientNavigationConsidered) return;
        item.clientNavigationConsidered = true;
        if (action.voiceOnly || !nativeVisible || !clientNavigationCurrent(item)) return;
        final long generation = connectionGeneration;
        final String token = clientConnectionToken;
        item.clientNavigationPending = true;
        JSONObject event = NativeVoiceJson.object("threadId", item.targetId, "profileId", profileId, "serverOrigin", origin,
            "identity", identity, "connectionGeneration", generation);
        main.post(() -> {
            if (!nativeVisible || !clientNavigationCurrent(item) || item.clientVoiceExpiresAt <= System.currentTimeMillis() ||
                !Objects.equals(token, clientConnectionToken) || generation != snapshot().optLong("connectionGeneration")) {
                item.clientNavigationPending = false; return;
            }
            for (Observer observer : observers) observer.event("openThread", event);
        });
    }
    private boolean clientNavigationCurrent(Active item) {
        Object current = inputSubmissionContext;
        return item.clientAction != null && (current == item.clientAction.navigationContext || current == item.clientNavigationResetContext);
    }
    private void validateTarget(Active item, boolean automatic, boolean playCue) {
        startNavigationDeadline(item);
        if ((automatic || item.replayListening) && item.blankRetryOf == null && defaultHeldBlocked()) { finishItem(item); return; }
        phase = "validating"; publish();
        long generation = connectionGeneration;
        item.inputContextRequest = http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(item.targetId) + "/input-context", null,
            (status, value, failure) -> handler.post(() -> {
                if (active != item || item.stopped || generation != connectionGeneration) return;
                item.inputContextRequest = null;
                if (authenticationLost(status, generation)) return;
                if (status != 200 || value == null || !item.targetId.equals(value.optString("threadId"))) { failActive("target_unavailable"); return; }
                try { NativeVoiceProtocol.inputContext(value); }
                catch (IllegalArgumentException error) { failActive("invalid_input_context"); return; }
                // Wire titles are canonical display text; native target metadata has its own smaller bound.
                item.targetTitle = NativeVoiceTitle.target(value.optString("threadTitle"));
                navigateClientListen(item);
                if (!clientVoiceStartCurrent(item)) return;
                if (retainedVoiceTarget != null && item.targetId.equals(retainedVoiceTarget.optString("threadId")))
                    retainVoiceTarget(item.targetId, item.targetTitle);
                if (item.clientListenStart && playCue) {
                    NativeClientActionQueue.Action action = item.clientAction;
                    item.backgroundControlStart = action.voiceOnly || !nativeVisible || inputSubmissionContext != action.navigationContext;
                }
                boolean announce = item.backgroundControlStart && playCue && !item.announcementStarted && settings.flag("announceRecordingThread");
                if (announce && !automatic && !item.replayListening) item.manualInputValidation = true;
                if (automatic) {
                    if (item.notification.supersededByInput(value)) { skipAutomaticItem(item, "superseded_by_input"); return; }
                    if (!automaticTargetCurrent(item, value)) { finishItem(item); return; }
                }
                if (item.replayListening && (!settings.flag("autoListen") || !canListen())) { finishItem(item); return; }
                if (item.replayListening || item.manualInputValidation) {
                    if (item.manualClientRequired && !canListen()) { failActive("voice_not_ready"); return; }
                    if (waitForTarget(item, value, () -> validateTarget(item, automatic, playCue))) return;
                    if (playCue && item.rearmRetries > 0 && !"ready".equals(value.optString("manualListenStatus"))) {
                        // The first send can briefly leave a new thread awaiting its running context.
                        if (item.listenInputRevision < 0) item.listenInputRevision = value.optLong("userInputRevision");
                        if (item.listenInputRevision == value.optLong("userInputRevision")) {
                            item.rearmRetries--;
                            handler.postDelayed(() -> {
                                if (active == item && !item.stopped && generation == connectionGeneration) validateTarget(item, false);
                            }, CONTINUOUS_RETRY_MS);
                            return;
                        }
                    }
                    if (item.continuous && item.listenInputRevision >= 0 &&
                        item.listenInputRevision != value.optLong("userInputRevision")) { finishItem(item); return; }
                    if (!manualCaptureAllowed(item, value, playCue)) {
                        if (item.replayListening) finishItem(item); else failActive("target_unavailable");
                        return;
                    }
                    if (playCue) item.manualActivityToken = value.optString("activityToken");
                }
                if (playCue) rememberListenContext(item, value);
                // The accepted recording destination can differ from the thread whose notice was spoken.
                item.recordingTargetAccepted = true;
                retainVoiceTarget(item.targetId, item.targetTitle);
                if (announce) announceTarget(item);
                else if (playCue) arm(item); else beginCapture(item);
            }));
    }
    /** Playback replies may target running or dormant threads under their current manual-input policy. */
    static boolean manualTargetCurrent(JSONObject context, String expectedActivityToken) {
        return "ready".equals(context.optString("manualListenStatus")) &&
            (expectedActivityToken == null || expectedActivityToken.equals(context.optString("activityToken")));
    }
    private static void rememberListenContext(Active item, JSONObject value) {
        item.listenInputRevision = value.optLong("userInputRevision");
        item.listenSourceTurnId = value.optString("sourceTurnId", null);
        item.listenProgressMuted = value.optBoolean("progressMuted");
    }
    private static boolean manualCaptureAllowed(Active item, JSONObject context, boolean initial) {
        // Starting or finishing the admitted turn can change the activity token without any new input.
        if (item.continuous || item.interrupted() || item.widgetOrigin) return continuousTargetCurrent(context, item.listenInputRevision);
        return manualTargetCurrent(context, initial ? null : item.manualActivityToken);
    }
    static boolean continuousTargetCurrent(JSONObject context, long inputRevision) {
        return "ready".equals(context.optString("manualListenStatus")) &&
            (inputRevision < 0 || context.optLong("userInputRevision") == inputRevision);
    }
    static boolean automaticContextCurrent(NativeVoiceQueue.Item notice, JSONObject context) {
        JSONObject target = notice.target;
        return target != null && notice.summarySourceCurrent(context) && context.optBoolean("automaticListenEligible") && context.optString("authority").equals("current") &&
            target.optString("activityToken").equals(context.optString("activityToken")) && !notice.supersededByInput(context) &&
            (!target.has("sourceTurnId") || target.optString("sourceTurnId").equals(context.optString("sourceTurnId")));
    }
    private boolean automaticTargetCurrent(Active item, JSONObject context) {
        return eligible(item.notification) && settings.flag("autoListen") && item.notification.followupModePermits(settings) &&
            !clientSuppressesFollowup(item.notification, item.blankRetryOf) && automaticContextCurrent(item.notification, context);
    }
    /** A separate request prevents reply playback callbacks from advancing recording preparation. */
    private void announceTarget(Active item) {
        if (active != item || item.stopped || !sessionStarted || !speechReady() || !audio.hasPermission()) { failActive("voice_not_ready"); return; }
        item.announcementStarted = true;
        item.announcementId = UUID.randomUUID().toString();
        String request = item.announcementId;
        phase = "announcing"; item.lastAudioId = request; audio.begin(request); publish();
        item.speechRequest = speechTransport().speak(request, NativeVoiceTitle.announcement(item.targetTitle), new NativeSpeechTransport.SpeechListener() {
            public void started(String id) {}
            public void pcm(String id, int sampleRate, byte[] bytes) { handler.post(() -> {
                if (active != item || item.stopped || !id.equals(item.announcementId)) return;
                audio.pcm(id, sampleRate, bytes);
            }); }
            public void completed(String id) { handler.post(() -> {
                if (active != item || item.stopped || !id.equals(item.announcementId)) return;
                item.speechRequest = null; audio.end(id);
            }); }
            public void failed(String id, NativeSpeechTransport.Failure failure) { speechFailed(id, failure.code); }
        });
        // Covers both synthesis and physical playback drain; internal capture retries do not repeat it.
        handler.postDelayed(() -> {
            if (active == item && !item.stopped && request.equals(item.announcementId)) failActive("recording_announcement_timeout");
        }, 60000);
    }
    private void arm(Active item) {
        if (active != item || !sessionStarted || !speechReady() || !audio.hasPermission()) { failActive("voice_not_ready"); return; }
        if (item.blankRetryOf == null && defaultHeldBlocked()) { if (item.automatic || item.replayListening) finishItem(item); else failActive("saved_recording_pending"); return; }
        if (item.automatic && (!settings.flag("autoListen") || !eligible(item.notification))) { finishItem(item); return; }
        if (item.replayListening && (!settings.flag("autoListen") || !canListen())) { finishItem(item); return; }
        if (item.monitorId != null) { beginCapture(item); return; } // Already capturing locally. Still validate after recognition startup.
        if (item.blankRetryOf != null || item.listenOrigin == ListenOrigin.AFTER_PLAYBACK ||
            !settings.flag("recognitionCues")) { capture(item); return; }
        phase = "arming"; item.cueId = UUID.randomUUID().toString(); publish();
        String cue = item.cueId;
        handler.postDelayed(() -> { if (active == item && cue.equals(item.cueId)) failActive("recognition_cue_timeout"); }, 15000);
        item.lastAudioId = cue; audio.cue(cue, NativeVoiceCue.Kind.START, settings.number("cueGain"));
    }
    private void capture(Active item) {
        if (active != item || item.stopped || !sessionStarted || !speechReady()) return;
        if (item.automatic && (!settings.flag("autoListen") || !eligible(item.notification))) { finishItem(item); return; }
        if (item.replayListening && (!settings.flag("autoListen") || !canListen())) { finishItem(item); return; }
        item.cueId = null;
        // The cue is asynchronous. A newer server activity epoch during it must prevent recording.
        if (item.automatic || item.replayListening || item.manualInputValidation) validateTarget(item, item.automatic, false); else beginCapture(item);
    }
    private void beginCapture(Active item) {
        if (active != item || item.stopped || !sessionStarted || !speechReady()) return;
        if (!clientVoiceStartCurrent(item)) return;
        if (item.automatic && (!settings.flag("autoListen") || !eligible(item.notification))) { finishItem(item); return; }
        if (item.replayListening && (!settings.flag("autoListen") || !canListen())) { finishItem(item); return; }
        if (item.manualClientRequired && !canListen()) { failActive("voice_not_ready"); return; }
        item.manualInputValidation = false;
        // A silent retry continues ordinary listening even if the default changed during capture.
        final boolean defaultHeld = item.blankRetryOf == null && settings.flag("keepListeningByDefault");
        if (defaultHeld && retainedDictation != null) { failActive("saved_recording_pending"); return; }
        item.automaticStart = item.automatic && item.notification != null && item.notification.hasInputRevision();
        item.readyValidationStarted = false;
        item.heldAuthorityResetPending = defaultHeld && (item.automaticStart || item.clientListenStart);
        item.defaultHeld = defaultHeld;
        if (defaultHeld) {
            item.automatic = false; item.replayListening = false;
            if (!item.heldAuthorityResetPending) { clientActions.clear(); inputSubmissionContext = new Object(); }
        }
        item.recordingId = UUID.randomUUID().toString(); item.captureId = UUID.randomUUID().toString();
        item.lateToggleBlocked = false;
        item.recordingBinding = binding; item.recordingSettings = settings;
        item.recordingEnvironment = dictationEnvironment.preset();
        item.recordingAudioQuality = uploadPreferences.audioQuality; phase = "arming";
        item.adopted = false; item.keepListening = false; item.reconnecting = false; item.longDictationDeadline = 0;
        item.captureStopping = false; item.captureEnded = false; item.endpointReached = false; item.endpoint = null;
        item.speechOnlyFinish = false;
        item.finishReason = null; item.finishIntentSaved = false; item.finishQueued = false; item.completionReceived = false; item.recognitionFinalized = false;
        item.record = null; item.completedText = null; item.mutationId = null; item.frozenComposerContext = null;
        item.capturePolicy = new NativeVoiceCapturePolicy(item.recordingSettings.number("recognitionStartTimeoutMs"),
            item.recordingSettings.number("recognitionCompletionTimeoutMs"), item.recordingSettings.number("recognitionEndSilenceMs"), item.recordingEnvironment);
        if (item.interrupted()) item.capturePolicy.confirmSpeechThrough(item.interruptedSamples);
        final String id = item.recordingId, owner = binding, secret = speechCredential;
        final long generation = connectionGeneration;
        publish();
        item.preflight = recordingBackend.preflight(item.recordingSettings, secret, (capabilities, error) -> handler.post(() -> {
            if (!ownsRecording(item, id) || generation != connectionGeneration) return;
            item.preflight = null;
            if (error != null) { failActive(error); return; }
            try { validateAudioQuality(item.recordingAudioQuality, capabilities); }
            catch (IllegalArgumentException unsupported) { failActive(unsupported.getMessage()); return; }
            RecordingStart starting = new RecordingStart(); item.recordingStart = starting;
            dictationWork(() -> {
                if (starting.cancelled) return starting;
                starting.journal = dictations.create(owner, id, item.targetId, item.targetTitle, recordingConfig(item.recordingSettings), item.widgetOrigin);
                // A held default must own its durable slot before any microphone or recognition transport starts.
                if (defaultHeld && !starting.cancelled) starting.adopted = starting.journal.adopt(true);
                return starting;
            }, (prepared, failure) -> {
                // Cancellation already queued its own cleanup directly behind creation, before any reconnect bootstrap.
                if (starting.cancelled) return;
                NativeDictationStore.Journal journal = prepared == null ? null : prepared.journal;
                if (!ownsRecording(item, id) || generation != connectionGeneration) {
                    if (journal != null) dictationWork(() -> { journal.discard(); return null; }, (ignored, ignoredError) -> {});
                    return;
                }
                if (failure != null) { failActive(code(failure)); return; }
                item.recordingStart = null;
                if (defaultHeld) {
                    item.record = prepared.adopted; acceptDictation(item.record);
                    item.adopted = true; item.keepListening = true;
                    item.capturePolicy.setHeld(true);
                    item.longDictationDeadline = SystemClock.elapsedRealtime() + item.recordingSettings.number("longDictationTimeoutMs");
                    scheduleLongDictationTimeout(item);
                }
                // Creation is serialized with journal cleanup. An arrival during that
                // write can now take over before opening a recognition connection.
                if (!defaultHeld && item.continuous && queue.size() > 0) {
                    drain();
                    if (active != item) return;
                }
                startRecordingCoordinator(item, journal, capabilities, secret, false);
                // Session configuration and microphone routing remain bounded independently of capture duration.
                handler.postDelayed(() -> {
                    if (ownsRecording(item, id) && phase.equals("arming")) failActive("recognition_capture_timeout");
                }, NativeSpeechCapabilities.MICROPHONE_ARMING_MS);
            });
        }));
    }
    private void startRecordingCoordinator(Active item, NativeDictationStore.Journal journal,
        NativeSpeechCapabilities capabilities, String secret, boolean retry) {
        final String id = item.recordingId;
        NativeVoiceSettings frozen = item.recordingSettings;
        item.recognitionTransport = recordingBackend.open(new NativeSpeechTransport.Config(
            frozen.text("speechEndpoint"), secret, frozen.text("sttModel"), frozen.text("ttsModel"),
            frozen.text("ttsVoice"), frozen.decimal("ttsSpeed"), item.recordingAudioQuality));
        final NativeSpeechTransport transport = item.recognitionTransport;
        item.recording = new NativeVoiceRecording(id, journal,
            (connectionId, listener) -> transport.openRecognition(connectionId, capabilities,
                item.recordingSettings.number("recognitionResultTimeoutMs"), listener),
            new NativeVoiceRecording.Listener() {
                public void ready(String recordingId) { handler.post(() -> {
                    if (!ownsRecording(item, recordingId) || retry || !phase.equals("arming")) return;
                    if (!clientVoiceStartCurrent(item)) return;
                    if (requiresReadyValidation(item)) validateReadyCapture(item, recordingId);
                    else recordAudio(item);
                }); }
                public void changed(String recordingId, boolean reconnecting) { handler.post(() -> {
                    if (!ownsRecording(item, recordingId)) return;
                    item.reconnecting = reconnecting; publish();
                }); }
                public void journalChanged(String recordingId, NativeDictationStore.Recording record) { handler.post(() -> {
                    if (!ownsRecording(item, recordingId)) return;
                    item.record = record; acceptDictation(record); publish();
                }); }
                public void completed(String recordingId, String text, boolean maySubmit) { handler.post(() -> {
                    if (!ownsRecording(item, recordingId)) return;
                    item.completedText = text; item.completedMaySubmit = maySubmit; item.completionReceived = true;
                    // A blank never needs a delivery policy. Don't hold the next listen for the network.
                    if (item.deliveryPreferenceRequest != null && blank(text)) {
                        item.deliveryPreferenceRequest.cancel();
                        resolveBackgroundPreference(item, recordingId, false);
                    }
                    maybeCompleteRecording(item);
                }); }
                public void failed(String recordingId, String reason, boolean retained) { handler.post(() -> {
                    if (!ownsRecording(item, recordingId)) return;
                    recordingFailed(item, reason, retained);
                }); }
            }, capabilities.hardSegmentMs(), item.recordingSettings.number("recognitionResultTimeoutMs"), item.recordingEnvironment);
        if (retry) item.recording.retry(); else item.recording.start(item.adopted);
    }
    /** The recognition handshake is asynchronous; check authority after it, immediately before microphone ownership. */
    private void validateReadyCapture(Active item, String recordingId) {
        if (item.readyValidationStarted) return;
        item.readyValidationStarted = true;
        requestReadyContext(item, recordingId);
    }
    private void requestReadyContext(Active item, String recordingId) {
        final long generation = connectionGeneration;
        item.inputContextRequest = http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(item.targetId) + "/input-context", null,
            (status, value, failure) -> handler.post(() -> {
                if (!ownsRecording(item, recordingId) || generation != connectionGeneration || !phase.equals("arming") || captureOwner == item) return;
                item.inputContextRequest = null;
                if (!clientVoiceStartCurrent(item)) return;
                if (authenticationLost(status, generation)) return;
                if (status != 200 || value == null || !item.targetId.equals(value.optString("threadId"))) {
                    abortBeforeAudio(item, "target_unavailable", true, true); return;
                }
                try { NativeVoiceProtocol.inputContext(value); }
                catch (IllegalArgumentException invalid) { abortBeforeAudio(item, "invalid_input_context", true, true); return; }
                if (item.automaticStart || item.automatic) {
                    if (item.notification.supersededByInput(value)) { skipAutomaticItem(item, "superseded_by_input"); return; }
                    if (!automaticTargetCurrent(item, value)) { abortBeforeAudio(item, "ineligible", false, false); return; }
                } else {
                    if (item.replayListening && (!settings.flag("autoListen") || !canListen())) {
                        abortBeforeAudio(item, "ineligible", false, false); return;
                    }
                    if (item.manualClientRequired && !canListen()) {
                        abortBeforeAudio(item, "voice_not_ready", true, true); return;
                    }
                    if (waitForTarget(item, value, () -> requestReadyContext(item, recordingId))) return;
                    if ((item.blankRetryOf != null || item.continuous) && item.listenInputRevision >= 0 &&
                        value.optLong("userInputRevision") != item.listenInputRevision) {
                        abortBeforeAudio(item, "superseded_by_input", false, false); return;
                    }
                    if (!manualCaptureAllowed(item, value, false)) {
                        abortBeforeAudio(item, "target_unavailable", !item.replayListening, !item.replayListening); return;
                    }
                }
                rememberListenContext(item, value);
                endNavigation(item);
                recordAudio(item);
            }));
    }
    private void recordAudio(Active item) {
        if (captureOwner == item) return;
        if (item.heldAuthorityResetPending) {
            Object previous = inputSubmissionContext, next = new Object();
            // Our own held transition clears other controls without invalidating this foreground navigation.
            // Publish its replacement fence first so the main-thread callback sees either valid context.
            if (item.clientListenStart && item.clientAction != null &&
                (previous == item.clientAction.navigationContext || previous == item.clientNavigationResetContext))
                item.clientNavigationResetContext = next;
            clientActions.clear();
            // Visibility changes publish from the main thread. They must win over this local reset.
            if (!INPUT_CONTEXT.compareAndSet(this, previous, next)) item.clientNavigationResetContext = null;
            item.heldAuthorityResetPending = false;
        }
        if (item.automaticStart) closeSummaryListen(item.notification.threadId, clientTurn(item.notification), item.captureId);
        item.inputTrace = inputCaptures.start(item.recordingSettings, item.keepListening, item.recordingAudioQuality, item.recordingEnvironment);
        if (item.inputTrace != null) {
            item.capturePolicy.observe(item.inputTrace);
            item.recording.observe(item.inputTrace);
        }
        item.lastAudioId = item.captureId; captureOwner = item;
        if (item.monitorId != null) {
            if (audio.attachMonitor(item.monitorId, item.captureId)) return;
            if (item.interrupted() || !audio.canRetryHandoff(item.monitorId)) {
                captureOwner = null;
                abortBeforeAudio(item, "audio_focus_lost", false, false);
                return;
            }
            item.monitorId = null;
            publish();
        }
        if (!audio.record(item.captureId, NativeVoiceInput.read(item.recordingSettings.value), item.blankRetryOf)) {
            if (item.widgetCommand != null) item.widgetCommand.feedback(message("audio_focus_lost"));
            cancelActive(false, "audio_focus_lost"); drain();
        }
    }
    /** A default-held slot is still empty before AudioRecord and must not become interrupted recovery. */
    private void abortBeforeAudio(Active item, String reason, boolean reportFailure, boolean discardActions) {
        abortBeforeAudio(item, reason, reportFailure, discardActions, true);
    }
    private void abortBeforeAudio(Active item, String reason, boolean reportFailure, boolean discardActions, boolean advance) {
        if (active != item || item.stopped || captureOwner == item || item.admission != null) return;
        cancelInputContext(item);
        if (discardActions) discardNoticeActions(item.notification);
        item.followUp = false; item.defaultHeld = false; item.keepListening = false; item.adopted = false;
        item.longDictationDeadline = 0; item.completedMaySubmit = false;
        if (item.preflight != null) item.preflight.cancel();
        item.preflight = null;
        if (item.recordingStart != null) { cancelRecordingStart(item, reason, reportFailure, advance); return; }
        stopRecognition(item); item.stopped = true;
        if (reportFailure) {
            if (item.widgetCommand != null) item.widgetCommand.feedback(message(reason));
            report(reason);
        }
        if (advance) finishItem(item);
        else {
            discardStaged(item);
        if (item.notification != null) {
            if (item.notification.opening()) item.notification.early.detach(); else queue.completed(item.id);
        }
            active = null; phase = sessionStarted ? "idle" : "off"; publish();
        }
    }
    private void cancelInputContext(Active item) {
        endNavigation(item);
        if (item.inputContextRequest != null) item.inputContextRequest.cancel();
        item.inputContextRequest = null;
        if (item.deliveryPreferenceRequest != null) item.deliveryPreferenceRequest.cancel();
        item.deliveryPreferenceRequest = null;
    }
    private static boolean requiresReadyValidation(Active item) {
        return item.automaticStart || item.clientListenStart || item.widgetOrigin || item.continuous || item.interrupted() || item.blankRetryOf != null;
    }
    private boolean waitingBeforeAudio(Active item) {
        return requiresReadyValidation(item) && item.recordingId != null && phase.equals("arming") &&
            captureOwner != item && !item.recognitionFinalized && item.admission == null;
    }
    private boolean ownsRecording(Active item, String id) {
        // Cancellation feedback keeps Active alive, but discarded capture callbacks have no authority.
        return active == item && !item.stopped && id != null && id.equals(item.recordingId) &&
            !discardedDictations.contains(item.recordingBinding + "\n" + id);
    }
    private void replyToChangedRecording(Reply reply, String owner, String id, long generation) {
        // Same-session Cancel supersedes an accepted mutation; acknowledge the current state.
        if (generation == connectionGeneration && Objects.equals(owner, binding) &&
            discardedDictations.contains(owner + "\n" + id)) reply.done(snapshot());
        else reply.failed("recording_changed", message("recording_changed"));
    }
    private static JSONObject recordingConfig(NativeVoiceSettings settings) {
        JSONObject config = new JSONObject();
        for (String key : new String[] { "speechProvider", "speechEndpoint", "sttModel", "inputDevice", "recognitionStartTimeoutMs",
            "recognitionCompletionTimeoutMs", "recognitionEndSilenceMs", "recognitionResultTimeoutMs", "longDictationTimeoutMs",
            "recognizeStopCommand", "recognitionCues", "cueGain", "followComposerMode" }) NativeVoiceJson.put(config, key, settings.value.opt(key));
        return config;
    }
    private void invalidateIdleTarget() {
        idleTargetRevision++;
        if (retainedVoiceTarget != null) retainedVoiceTarget = NativeVoiceJson.object(
            "threadId", retainedVoiceTarget.optString("threadId"), "threadTitle", retainedVoiceTarget.opt("threadTitle"),
            "revision", idleTargetRevision);
    }
    private void clearRetainedVoiceTarget() {
        retainedVoiceTarget = null;
        invalidateIdleTarget();
    }
    private void retainVoiceTarget(String threadId, String threadTitle) {
        if (threadId == null || binding == null || !sessionStarted || !settings.active() || settings.flag("pinDefaultVoiceThread")) return;
        String title = NativeVoiceTitle.target(threadTitle);
        if (retainedVoiceTarget != null && threadId.equals(retainedVoiceTarget.optString("threadId")) &&
            Objects.equals(title, NativeVoiceJson.nullableString(retainedVoiceTarget, "threadTitle", 512))) return;
        invalidateIdleTarget();
        retainedVoiceTarget = NativeVoiceJson.object("threadId", threadId, "threadTitle", title, "revision", idleTargetRevision);
    }
    /** Every new item invalidates idle controls, even another item for the same thread or a threadless notice. */
    private void activate(Active item) {
        active = item;
        if (item.widgetCommand != null) item.widgetCommand.interaction = item.id;
        invalidateIdleTarget();
        // A reserved turn notice has not yet passed playback freshness, and a silent follow-up has no spoken destination.
        if (item.notification != null && (!item.playbackOrigin || !item.playbackTargetAccepted)) return;
        if (item.playbackOrigin) retainVoiceTarget(item.noticeThread, item.noticeTitle);
        else if (item.targetId != null) retainVoiceTarget(item.targetId, item.targetTitle);
        else retainVoiceTarget(item.noticeThread, item.noticeTitle);
    }
    /** Unpinning during an interaction restores that interaction's current voice destination. */
    private void retainCurrentVoiceTarget() {
        if (active == null) return;
        if (active.notification != null && active.playbackOrigin && !active.playbackTargetAccepted) return;
        if (active.notification != null && !active.recordingTargetAccepted) {
            if (active.playbackOrigin) retainVoiceTarget(active.noticeThread, active.noticeTitle);
            return;
        }
        if (playingSpeech()) retainVoiceTarget(active.noticeThread, active.noticeTitle);
        else if (active.targetId != null) retainVoiceTarget(active.targetId, active.targetTitle);
        else retainVoiceTarget(active.noticeThread, active.noticeTitle);
    }
    private boolean canReleaseRetainedTarget() {
        return active == null && retainedVoiceTarget != null && binding != null && sessionStarted && settings.active() &&
            !settings.flag("pinDefaultVoiceThread");
    }
    private boolean releaseRetainedVoiceTarget(long expectedRevision) {
        if (!canReleaseRetainedTarget() || retainedVoiceTarget.optLong("revision") != expectedRevision) return false;
        clearRetainedVoiceTarget();
        return true;
    }
    private void manual(JSONObject args) {
        NativeVoiceJson.keys(args, "threadId", "threadTitle", "continuous");
        String target = NativeVoiceJson.nullableString(args, "threadId", 512), title = NativeVoiceJson.nullableString(args, "threadTitle", 512);
        startManualRecording(manualTarget(NativeVoiceJson.object("threadId", target, "threadTitle", title), nextRecordingTarget,
            settings.value, retainedVoiceTarget, NativeVoiceJson.object("visible", foregroundVisible, "threadId", foregroundThread, "threadTitle", foregroundTitle)), ManualStartOrigin.APP, null,
            args.has("continuous") && NativeVoiceJson.bool(args, "continuous"));
    }
    /** Where queueReplay left a turn's replay; each reason is also the replay_turn client command's result reason. */
    enum ReplayDisposition {
        /** The replay is the active item: voice was idle. */
        PLAYING("replay_playing"),
        /** The replay waits behind current speech, recording, or saved-recording recovery. */
        QUEUED("replay_queued"),
        /** That thread and turn's speech was already playing or pending; nothing was added. */
        DUPLICATE("replay_already_queued");
        final String reason;
        ReplayDisposition(String reason) { this.reason = reason; }
    }
    /** The bridge's speakReply: a duplicate is a successful no-op, and refusals fail the bridge call. */
    private void speakReply(JSONObject args) {
        queueReplay(NativeVoiceQueue.replayRequest(args));
    }
    /**
     * Queues one turn's reply behind current voice work for the bridge and the replay_turn client command alike.
     * Readiness matches an explicit Start, without microphone or notification policy. Throws voice_not_ready,
     * voice_reply_empty, or voice_queue_full; the request comes from NativeVoiceQueue.replayRequest.
     */
    private ReplayDisposition queueReplay(JSONObject request) {
        if (!sessionStarted || !settings.active() || !speechReady() || binding == null) throw new IllegalStateException("voice_not_ready");
        NativeVoiceQueue.Item item = NativeVoiceQueue.Item.replay(request, replayTitle(request), settings);
        if (active != null && active.replay != null && (phase.equals("synthesizing") || phase.equals("speaking")) &&
            active.replay.sameReplay(item)) {
            traceItem(NativeVoiceDiagnostics.Event.DROPPED, item, "duplicate"); return ReplayDisposition.DUPLICATE;
        }
        if (!queue.addReplay(item)) return ReplayDisposition.DUPLICATE;
        drain();
        return active != null && active.replay == item ? ReplayDisposition.PLAYING : ReplayDisposition.QUEUED;
    }
    /** Display only: the WebView's non-blank title first, otherwise one this device already holds for the thread. */
    private String replayTitle(JSONObject request) {
        String threadId = request.optString("threadId"), provided = NativeVoiceJson.nullableString(request, "threadTitle", 512);
        if (provided != null && !blank(provided)) return provided;
        if (foregroundVisible && threadId.equals(foregroundThread) && foregroundTitle != null) return foregroundTitle;
        if (retainedVoiceTarget != null && threadId.equals(retainedVoiceTarget.optString("threadId")))
            return NativeVoiceJson.nullableString(retainedVoiceTarget, "threadTitle", 512);
        return threadId.equals(settings.text("voiceThreadId")) ? settings.text("voiceThreadTitle") : null;
    }
    /** All background controls use the same next destination as the idle voice card. */
    private void startBackgroundRecording() {
        startBackgroundRecording(null, false);
    }
    private void startBackgroundRecording(WidgetCommand command, boolean continuous) {
        startManualRecording(manualTarget(null, nextRecordingTarget, settings.value, retainedVoiceTarget,
            NativeVoiceJson.object("visible", foregroundVisible, "threadId", foregroundThread, "threadTitle", foregroundTitle)),
            ManualStartOrigin.BACKGROUND_CONTROL, command, continuous);
    }
    private enum ManualStartOrigin { APP, BACKGROUND_CONTROL }
    private void startManualRecording(JSONObject selected, ManualStartOrigin source, WidgetCommand command, boolean continuous) {
        clientActions.clear(); boolean cancelledVoice = cancelPreparingClientVoice(); inputSubmissionContext = new Object();
        try {
            if (!sessionStarted || !speechReady() || binding == null) throw new IllegalStateException("voice_not_ready");
            if (defaultHeldBlocked()) throw new IllegalStateException("saved_recording_pending");
            if (active != null || blockingDictation()) throw new IllegalStateException("voice_busy");
            String target = NativeVoiceJson.nullableString(selected, "threadId", 512), title = NativeVoiceJson.nullableString(selected, "threadTitle", 512);
            if (target == null) throw new IllegalStateException("voice_target_required");
            // Retained replies need fresh manual authority even while another thread is viewed.
            // Remembering the viewed destination still preserves its ordinary Start behavior.
            boolean retained = nextRecordingTarget == null && !settings.flag("pinDefaultVoiceThread") &&
                !(foregroundVisible && target.equals(foregroundThread)) && retainedVoiceTarget != null && target.equals(retainedVoiceTarget.optString("threadId"));
            nextRecordingTarget = null;
            Active item = new Active(target, title);
            item.widgetOrigin = command != null;
            item.widgetCommand = command;
            item.manualInputValidation = retained || continuous || item.widgetOrigin;
            item.speechOnlyLoop = continuous && command != null;
            item.continuous = continuous; item.manualClientRequired = continuous || item.widgetOrigin;
            item.backgroundControlStart = source != ManualStartOrigin.APP;
            activate(item); validateTarget(item, false);
        } finally {
            // A successful manual start keeps priority over notifications queued behind the cancelled action.
            if (cancelledVoice && active == null) drain();
        }
    }
    private void setNextRecordingTarget(JSONObject args) {
        NativeVoiceJson.keys(args, "threadId", "threadTitle");
        String target = NativeVoiceJson.string(args, "threadId", 512), title = NativeVoiceJson.nullableString(args, "threadTitle", 512);
        if (binding == null) throw new IllegalStateException("authentication_required");
        if (!settings.active()) throw new IllegalStateException("voice_not_ready");
        clientActions.clear(); boolean cancelledVoice = cancelPreparingClientVoice(); inputSubmissionContext = new Object();
        if (active != null) throw new IllegalStateException("voice_busy");
        nextRecordingTarget = NativeVoiceJson.object("threadId", target, "threadTitle", title);
        invalidateIdleTarget();
        if (cancelledVoice) drain();
    }
    /** All manual starts and idle notification metadata share the card's target precedence. */
    static JSONObject manualTarget(JSONObject supplied, JSONObject pending, JSONObject settings, JSONObject retained, JSONObject foreground) {
        String target = supplied == null ? null : NativeVoiceJson.nullableString(supplied, "threadId", 512);
        String title = supplied == null ? null : NativeVoiceJson.nullableString(supplied, "threadTitle", 512);
        if (target == null && pending != null) {
            target = NativeVoiceJson.nullableString(pending, "threadId", 512); title = NativeVoiceJson.nullableString(pending, "threadTitle", 512);
        }
        if (target == null && settings != null) {
            if (settings.optBoolean("pinDefaultVoiceThread")) {
                target = NativeVoiceJson.nullableString(settings, "voiceThreadId", 512);
                return NativeVoiceJson.object("threadId", target, "threadTitle",
                    target == null ? null : NativeVoiceJson.nullableString(settings, "voiceThreadTitle", 512));
            }
            String visible = foreground != null && foreground.optBoolean("visible") ? NativeVoiceJson.nullableString(foreground, "threadId", 512) : null;
            if (retained != null && !Objects.equals(visible, NativeVoiceJson.nullableString(retained, "threadId", 512))) {
                target = NativeVoiceJson.nullableString(retained, "threadId", 512); title = NativeVoiceJson.nullableString(retained, "threadTitle", 512);
            }
            if (target == null && visible != null) {
                target = visible; title = NativeVoiceJson.nullableString(foreground, "threadTitle", 512);
            }
            if (target == null) {
                target = NativeVoiceJson.nullableString(settings, "voiceThreadId", 512); title = NativeVoiceJson.nullableString(settings, "voiceThreadTitle", 512);
            }
        }
        return NativeVoiceJson.object("threadId", target, "threadTitle", target == null ? null : title);
    }
    private void retarget(JSONObject args, Reply reply) {
        clientActions.clear(); boolean cancelledVoice = cancelPreparingClientVoice(); inputSubmissionContext = new Object();
        try {
            NativeVoiceJson.keys(args, "recordingId", "threadId", "threadTitle");
            // Parse both fields first: a rejected title must not leave the capture retargeted.
            String target = NativeVoiceJson.string(args, "threadId", 512), title = NativeVoiceJson.nullableString(args, "threadTitle", 512);
            Active item = requireRecording(NativeVoiceJson.string(args, "recordingId", 160));
            if (!phase.equals("listening") || item.captureStopping || item.endpointReached) throw new IllegalStateException("voice_not_listening");
            if (item.recordingMutationPending) throw new IllegalStateException("recording_operation_pending");
            synchronized (item.captureLock) {
                if (item.captureStopping || item.endpointReached) throw new IllegalStateException("voice_not_listening");
                item.recordingMutationPending = true;
                item.retargetPending = true;
            }
            boolean supersedesNavigation = item.navigation != null;
            if (supersedesNavigation) {
                cancelInputContext(item);
                synchronized (item.captureLock) { item.capturePolicy.targetReady(); }
            }
            publish();
            final String recordingId = item.recordingId, recordingBinding = item.recordingBinding;
            final long generation = connectionGeneration;
            dictationWork(() -> dictations.retarget(recordingBinding, recordingId, target, title), (record, error) -> {
                if (!ownsRecording(item, recordingId)) { replyToChangedRecording(reply, recordingBinding, recordingId, generation); return; }
                item.recordingMutationPending = false;
                item.retargetPending = false;
                if (error != null) {
                    if (supersedesNavigation) failActive(code(error));
                    publish(); reply.failed(code(error), message(code(error))); return;
                }
                item.nextThreadId = null; item.nextThreadTitle = null;
                // This edit was accepted before any finishing boundary, even if its durable acknowledgment arrived later.
                item.listenOrigin = ListenOrigin.EXPLICIT;
                item.interruptedResume = null;
                if (!item.targetId.equals(target)) item.listenInputRevision = -1;
                item.targetId = target; item.targetTitle = title; item.automatic = false; item.replayListening = false;
                invalidateIdleTarget(); retainVoiceTarget(target, title);
                item.record = record; acceptDictation(record); publish(); reply.done(snapshot());
            });
        } finally {
            if (cancelledVoice && active == null) drain();
        }
    }
    private Active requireRecording(String id) {
        if (active == null || id == null || !id.equals(active.recordingId) || active.stopped)
            throw new IllegalStateException("recording_changed");
        return active;
    }
    private void requireInteraction(String id) {
        if (active == null || id == null || !id.equals(active.id) || active.stopped) throw new IllegalStateException("voice_interaction_changed");
    }
    private void setKeepListening(JSONObject args, Reply reply) {
        NativeVoiceJson.keys(args, "recordingId", "enabled");
        Active item = requireRecording(NativeVoiceJson.string(args, "recordingId", 160));
        boolean enabled = NativeVoiceJson.bool(args, "enabled");
        if (!phase.equals("listening") || item.captureStopping || item.endpointReached) throw new IllegalStateException("voice_not_listening");
        if (item.recordingMutationPending || item.navigation != null) throw new IllegalStateException("recording_operation_pending");
        if (enabled && retainedDictation != null && !retainedDictation.id.equals(item.recordingId))
            throw new IllegalStateException("saved_recording_pending");
        if (enabled == item.keepListening) { reply.done(snapshot()); return; }
        synchronized (item.captureLock) {
            if (item.captureStopping || item.endpointReached) throw new IllegalStateException("voice_not_listening");
            if (enabled) {
                item.capturePolicy.setHeld(true); item.automatic = false; item.replayListening = false; item.adopted = true;
                if (item.inputTrace != null) item.inputTrace.event("keep_listening_on");
                if (item.longDictationDeadline == 0) item.longDictationDeadline = SystemClock.elapsedRealtime() + item.recordingSettings.number("longDictationTimeoutMs");
            }
            item.recordingMutationPending = true;
        }
        if (enabled) {
            clientActions.clear(); inputSubmissionContext = new Object();
            scheduleLongDictationTimeout(item);
        }
        publish();
        final String recordingId = item.recordingId;
        final String recordingBinding = item.recordingBinding;
        final long generation = connectionGeneration;
        item.recording.setKeepListening(enabled, error -> handler.post(() -> {
            if (!ownsRecording(item, recordingId)) {
                replyToChangedRecording(reply, recordingBinding, recordingId, generation); return;
            }
            item.recordingMutationPending = false;
            if (error != null) {
                interruptRecording(item, error); reply.failed(error, message(error)); return;
            }
            item.keepListening = enabled;
            if (!enabled && !item.captureStopping) synchronized (item.captureLock) {
                boolean knownSpeech = item.capturePolicy.sawSpeech() || item.record != null && !blank(item.record.text);
                item.capturePolicy.setHeld(false); item.capturePolicy.resetTiming(knownSpeech);
                if (item.inputTrace != null) item.inputTrace.event("keep_listening_off_reset");
            }
            publish(); reply.done(snapshot());
        }));
    }
    private void setContinuousDictation(JSONObject args) { setContinuousDictation(args, false); }
    private void setContinuousDictation(JSONObject args, boolean fromOverlay) {
        NativeVoiceJson.keys(args, "recordingId", "enabled");
        Active item = requireRecording(NativeVoiceJson.string(args, "recordingId", 160));
        boolean enabled = NativeVoiceJson.bool(args, "enabled");
        synchronized (item.captureLock) {
            if (item.finishReason == NativeVoiceRecording.FinishReason.SEND || automaticallyFinishingSpeech(item)) {
                // A hold begun before a speech endpoint can still change the next mic start.
                // A disconnect or uncertain admission permanently closes that window.
                if (enabled && (item.finishReason == NativeVoiceRecording.FinishReason.SEND || item.lateToggleBlocked)) return;
            } else {
                String blocked = sendRecordingBlockedReason();
                if (blocked != null) throw new IllegalStateException(blocked);
                if (item.continuous == enabled) return;
                item.capturePolicy.restartSpeechWait();
            }
            item.automatic = false; item.replayListening = false;
            if (item.continuous != enabled) item.speechOnlyLoop = enabled && fromOverlay;
            item.continuous = enabled;
            item.listenOrigin = ListenOrigin.EXPLICIT;
            if (!enabled) { item.nextThreadId = null; item.nextThreadTitle = null; item.interruptedResume = null; }
        }
    }
    private void sendRecording(JSONObject args) {
        sendRecording(args, null);
    }
    private void sendRecording(JSONObject args, Feedback bar) {
        NativeVoiceJson.keys(args, "recordingId");
        Active item = requireRecording(NativeVoiceJson.string(args, "recordingId", 160));
        finishCapture(item, NativeVoiceRecording.FinishReason.SEND, bar);
    }
    /** Called under captureLock, including the gap before an endpoint reaches the owner thread. */
    private static boolean automaticallyFinishingSpeech(Active item) {
        if (item.finishReason != null && item.finishReason != NativeVoiceRecording.FinishReason.AUTOMATIC) return false;
        return item.endpoint == NativeVoiceCapturePolicy.End.SILENCE || item.endpoint == NativeVoiceCapturePolicy.End.MAX_DURATION ||
            item.finishReason == NativeVoiceRecording.FinishReason.AUTOMATIC &&
                (item.recognitionFinalized || item.capturePolicy != null && item.capturePolicy.sawSpeech());
    }
    private void scheduleLongDictationTimeout(Active item) {
        final long deadline = item.longDictationDeadline;
        handler.postDelayed(() -> {
            if (active != item || item.stopped || deadline != item.longDictationDeadline || item.captureStopping) return;
            long remaining = deadline - SystemClock.elapsedRealtime();
            if (remaining > 0) { scheduleLongDictationTimeout(item); return; }
            finishCapture(item, NativeVoiceRecording.FinishReason.TIMEOUT);
        }, Math.max(1, deadline - SystemClock.elapsedRealtime()));
    }
    private void skipByUser() { skipByUser(null); }
    private void skipByUser(WidgetCommand command) {
        // Listen now reserves the mic even if more replies are already waiting.
        if (active != null && active.resume != null) {
            active.listenOrigin = ListenOrigin.EXPLICIT;
            active.widgetOrigin = command != null;
            active.widgetCommand = command;
        }
        skip();
    }
    private void skip() {
        Active item = active;
        if (waitingForUpdate()) { finishItem(item); return; }
        // A speech control may arrive after its follow-up has begun. The immutable
        // interaction still owns that unsent capture, including a held default.
        if (item == null || !item.playbackOrigin || item.admission != null) throw new IllegalStateException("voice_not_speaking");
        noteSubmitted(item); cancelInputContext(item);
        if (item.notification != null && item.notification.opening()) item.notification.early.skipped = true;
        discardStaged(item);
        traceActive(NativeVoiceDiagnostics.Event.PLAYBACK_STOPPED, item, "skipped");
        closeSummaryListen(item.notification);
        item.followUp = false; item.replayListening = false; item.manualInputValidation = false; item.manualClientRequired = false;
        if (item.recordingStart != null) { cancelRecordingStart(item, "skipped", false, true); return; }
        item.stopped = true; item.ttsId = null; item.announcementId = null; item.cueId = null; item.completionCueId = null; item.afterCompletionCue = null;
        if (item.speechRequest != null) item.speechRequest.cancel();
        if (item.preflight != null) item.preflight.cancel();
        item.speechRequest = null; item.preflight = null;
        stopRecognition(item);
        // Completing this playback releases a deferred agent action without
        // deleting it or treating it as this item's optional automatic listen.
        finishItem(item);
    }
    /** Explicit playback Stop ends this unsent interaction and returns targeting to ordinary manual policy. */
    private void stopPlayback() {
        if (active != null && active.resume != null) { stopInteraction(); return; }
        Active item = active;
        if (item == null || !item.playbackOrigin || item.admission != null) throw new IllegalStateException("voice_not_speaking");
        closeSummaryListen(item.notification);
        queue.clearPending(); clientActions.clear(); inputSubmissionContext = new Object();
        // Cancellation can publish idle synchronously or while settling recording creation.
        // Release the spoken destination first so neither path exposes an actionable stale target.
        clearRetainedVoiceTarget();
        cancelActive(false, "stopped"); drain();
    }
    private boolean playingSpeech() {
        return active != null && (phase.equals("speaking") || phase.equals("synthesizing") || phase.equals("waiting_for_reply_text"));
    }
    private boolean canRecordDuringPlayback() {
        return playingSpeech() && canListen() && !blockingDictation() && !defaultHeldBlocked() && active.noticeThread != null;
    }
    private NativeVoiceSettings interruptionSettings(Active item) {
        return interruptsEnabled() && canRecordDuringPlayback() &&
            item.notification != null && item.notification.interruptible(settings) ? settings : null;
    }
    private boolean canContinueMonitor(Active item) {
        if (!item.continuous || item.resume == null || item.listenOrigin != ListenOrigin.AFTER_PLAYBACK ||
            item.stopped || !conversationalListening() || item.nextThreadId != null ||
            !item.resume.threadId.equals(item.replyThread)) return false;
        // Regular replies can have several chunks without prefetching a staged spool.
        if (item.notification != null && !item.notification.opening()) {
            for (int next = item.chunk + 1; next < item.chunks.size(); next++)
                if (!NativeSpeechText.isBlank(item.chunks.get(next))) return false;
        }
        return true;
    }
    public void interruptionChanged(String id) { handler.post(() -> {
        if (active != null && id.equals(active.ttsId)) publish();
    }); }
    public void interruptionConfirmed(String id) { handler.post(() -> {
        if (active == null || !id.equals(active.ttsId) || !audio.armed(id)) return;
        int samples = interruptionSettings(active) == null ? 0 : audio.reserveInterruption(id);
        if (samples == 0) { audio.disableInterruption(); publish(); return; }
        startPlaybackReply(id, samples, null);
    }); }
    private boolean canRetargetInterruption(NativeVoiceAudio.Monitor monitor) {
        // Keep the same button through synthesis gaps without claiming the microphone is on.
        return playingSpeech() && (monitor.armed() || active.monitorStarted &&
            (monitor == NativeVoiceAudio.Monitor.PREPARING || active.ttsId == null)) &&
            interruptionSettings(active) != null;
    }
    private void retargetInterruption(JSONObject args) {
        NativeVoiceJson.keys(args, "interactionId", "threadId");
        requireInteraction(NativeVoiceJson.string(args, "interactionId", 160));
        String thread = NativeVoiceJson.string(args, "threadId", 512);
        if (!canRetargetInterruption(audio.monitor(active.ttsId)))
            throw new IllegalStateException("voice_interaction_changed");
        if (!thread.equals(visibleThread())) throw new IllegalStateException("target_unavailable");
        // The owner thread serializes this choice with confirmation. An interruption
        // validates the chosen target before any buffered audio can leave the device.
        active.replyThread = thread;
        active.replyTitle = foregroundTitle;
        if (active.notification.early != null) {
            active.notification.early.replyThread = thread;
            active.notification.early.replyTitle = foregroundTitle;
        }
    }
    /** Reserve an explicit reply before any pending speech can drain. */
    private void recordDuringPlayback() { recordDuringPlayback(null); }
    private void recordDuringPlayback(WidgetCommand command) {
        if (!playingSpeech()) throw new IllegalStateException("voice_not_speaking");
        if (!canListen()) throw new IllegalStateException("voice_not_ready");
        if (defaultHeldBlocked()) throw new IllegalStateException("saved_recording_pending");
        if (blockingDictation()) throw new IllegalStateException("voice_busy");
        if (active.resume != null) { skipByUser(command); return; }
        startPlaybackReply(null, 0, command);
    }
    private void startPlaybackReply(String interruptionId, int confirmedSamples, WidgetCommand command) {
        Active playback = active;
        String target = playback.replyThread, title = playback.replyTitle;
        closeSummaryListen(active.notification);
        if (target == null) throw new IllegalStateException("voice_target_required");
        clientActions.clear(); inputSubmissionContext = new Object();
        cancelActive(true, "record_during_playback", false, true, interruptionId != null);
        nextRecordingTarget = null;
        Active item = new Active(target, title); item.manualInputValidation = true; item.manualClientRequired = true;
        item.widgetOrigin = command != null;
        item.widgetCommand = command;
        item.monitorId = interruptionId; item.interruptedSamples = confirmedSamples;
        if (playback.resume != null) {
            item.interruptedResume = playback.resume;
            item.speechOnlyLoop = playback.resume.speechOnly;
            item.widgetOrigin |= item.speechOnlyLoop;
            item.listenOrigin = playback.listenOrigin;
            item.continuous = true;
            item.nextThreadId = playback.nextThreadId; item.nextThreadTitle = playback.nextThreadTitle;
        }
        activate(item);
        if (item.interrupted() && settings.flag("followComposerMode")) readInterruptionPreference(item);
        validateTarget(active, false);
    }
    /** A hidden thread has no live composer. Fetch its preference alongside validation, without
     * blocking capture. A missing/late lookup safely leaves a busy destination on Queue. */
    private void readInterruptionPreference(Active item) {
        String thread = item.targetId;
        readDeliveryPreference(thread, steer -> {
            if (active == item && !item.stopped && thread.equals(item.targetId)) item.interruptedSteer = steer;
        });
    }
    private Call readDeliveryPreference(String thread, Consumer<Boolean> result) {
        return http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(thread) + "/summary", null,
            (status, value, failure) -> handler.post(() -> {
                if (status != 200 || value == null || !thread.equals(value.optString("id"))) {
                    result.accept(false); return;
                }
                // The thread summary omits the default Steer preference.
                JSONObject preference = value.optJSONObject("deliveryPreference");
                result.accept(!value.has("deliveryPreference") || preference != null && "steer".equals(preference.optString("mode")));
            }));
    }
    private void cancelActive(boolean cancelAdmission, String reason) {
        cancelActive(cancelAdmission, reason, true);
    }
    private void cancelActive(boolean cancelAdmission, String reason, boolean publishState) {
        cancelActive(cancelAdmission, reason, publishState, true);
    }
    /** Notification presentation policy does not revoke an accepted explicit destination. */
    private void cancelPresentation(String reason) {
        // Revoking a reply's presentation doesn't revoke the user's pending manual recording.
        if (active != null && active.resume != null && playingSpeech() && canListen()) { skip(); return; }
        NativeVoiceQueue.Item notice = active == null ? null : active.notification;
        cancelActive(true, reason, true, false);
        if (notice != null && !notice.opening()) clientActions.drained(notice.id);
        handler.post(this::drain);
    }
    private void cancelActive(boolean cancelAdmission, String reason, boolean publishState, boolean discardSourceAction) {
        cancelActive(cancelAdmission, reason, publishState, discardSourceAction, false);
    }
    private void cancelActive(boolean cancelAdmission, String reason, boolean publishState, boolean discardSourceAction, boolean preserveMic) {
        Active old = active; if (old == null) return;
        if (old.inputTrace != null) old.inputTrace.stop(reason);
        boolean opening = old.notification != null && old.notification.opening();
        clearSpeechTimeout(old); discardStaged(old);
        if (opening && !preserveMic) audio.stop();
        noteSubmitted(old);
        if (opening) {
            if (reason.equals("stopped") || reason.equals("record_during_playback")) old.notification.early.skipped = true;
            old.notification.early.detach();
        }
        cancelInputContext(old);
        if (old.composerHandoff != null && old.composerHandoff.claimed && !old.composerHandoff.finished) {
            // The UI may already have adopted the speech. Keep the reservation until its live completion arrives,
            // and hide the original recovery rather than offer another sender after Stop/Off/service detach.
            old.stopped = true; active = null; audio.stop(); closeRecordingTransport(old);
            if (captureOwner == old) captureOwner = null;
            if (old.notification != null) {
                queue.completed(old.id);
                if (discardSourceAction) discardNoticeActions(old.notification);
            }
            phase = sessionStarted ? "idle" : "off";
            if (publishState) publish();
            return;
        }
        if (old.playbackOrigin) traceActive(NativeVoiceDiagnostics.Event.PLAYBACK_STOPPED, old, reason);
        if (waitingBeforeAudio(old)) { abortBeforeAudio(old, reason, false, discardSourceAction, false); return; }
        if (old.recordingStart != null) { cancelRecordingStart(old, reason, false); return; }
        if ((old.recoveryRecognition || old.recoverySend) && ownsRecording(old, old.recordingId)) {
            if (old.admission != null && cancelAdmission) cancelEntry(old.recordingBinding, old.admission.optString("mutationId"), true);
            interruptRecording(old, reason); return;
        }
        if (old.adopted && ownsRecording(old, old.recordingId) && old.admission == null && !reason.equals("stopped") && !reason.equals("discarded")) {
            interruptRecording(old, reason);
            if (old.admission != null && cancelAdmission) cancelEntry(old.recordingBinding, old.admission.optString("mutationId"), true);
            return;
        }
        if (old.notification != null && !old.notification.opening()) {
            queue.completed(old.id);
            if (discardSourceAction) discardNoticeActions(old.notification);
        }
        old.stopped = true; active = null;
        if (!opening && !preserveMic) audio.stop();
        if (captureOwner == old) captureOwner = null;
        if (old.admission != null && cancelAdmission) cancelEntry(binding, old.admission.optString("mutationId"), true);
        if (old.speechRequest != null) old.speechRequest.cancel();
        if (old.preflight != null) old.preflight.cancel();
        if (old.recording != null) old.recording.discard();
        if (old.recordingId != null && old.admission == null && (old.composerHandoff == null || !old.composerHandoff.finished))
            discardStoredRecording(old.recordingBinding, old.recordingId);
        closeRecordingTransport(old);
        old.speechRequest = null; old.recording = null;
        phase = sessionStarted ? "idle" : "off";
        if (publishState) publish();
    }
    private void finishItem(Active item) { finishItem(item, null); }
    private void finishItem(Active item, String admittedMode) {
        if (active != item) return;
        noteSubmitted(item); clearSpeechTimeout(item); cancelInputContext(item);
        traceActive(NativeVoiceDiagnostics.Event.INTERACTION_FINISHED, item, null);
        discardStaged(item);
        if (item.notification != null) {
            if (item.notification.opening()) item.notification.early.detach(); else queue.completed(item.id);
        }
        if (captureOwner == item) captureOwner = null;
        active = null;
        boolean resume = (admittedMode != null && !item.stopped || item.resume != null) && item.continuous &&
            item.frozenComposerGeneration == connectionGeneration && canListen() && !blockingDictation() && !defaultHeldBlocked();
        String monitorId = null;
        if (item.playbackOrigin && item.recordingId == null)
            monitorId = audio.finishPlayback(item.lastAudioId, resume && canContinueMonitor(item));
        else audio.stop();
        closeRecordingTransport(item);
        phase = sessionStarted ? "idle" : "off";
        // Revalidate the reserved destination before any buffered microphone data leaves the device.
        if (resume) {
            ContinuousTarget target = item.continuousTarget();
            NativeVoiceFirstUpdate update = "submit".equals(admittedMode) ? expectedFirstUpdate(item) : null;
            if (update != null) {
                Active wait = new Active(target.threadId, target.title);
                wait.resume = new ContinuousTarget(target.threadId, target.title, update.inputRevision, false, target.speechOnly);
                wait.speechOnlyLoop = target.speechOnly;
                wait.listenOrigin = ListenOrigin.AFTER_SEND;
                wait.continuous = true; wait.firstUpdate = update; wait.frozenComposerGeneration = connectionGeneration;
                wait.silentCompletionTurn = item.silentCompletionTurn;
                activate(wait);
                phase = "waiting_for_update";
                handler.postDelayed(() -> expireFirstUpdate(update), NativeVoiceFirstUpdate.WAIT_MS);
            } else startContinuousRecording(target, admittedMode != null ? ListenOrigin.AFTER_SEND : item.listenOrigin, monitorId,
                item.resume != null && item.widgetOrigin ? item.widgetCommand : null);
        }
        if (item.notification != null && !item.notification.opening()) clientReplyDrained(item.id);
        publish(); drain();
    }
    private boolean shouldWaitForUpdate(Active item) {
        return item.continuous && item.nextThreadId == null && !conversationalListening() &&
            item.targetId.equals(item.continuousTarget().threadId) &&
            policyKnown && NativeVoiceFirstUpdate.enabled(settings, policy, item.targetId);
    }
    private NativeVoiceFirstUpdate expectedFirstUpdate(Active item) {
        if (item.listenInputRevision < 0 || item.listenProgressMuted || !shouldWaitForUpdate(item)) return null;
        return new NativeVoiceFirstUpdate(item.targetId, item.targetTitle, item.listenInputRevision, item.listenSourceTurnId, item.frozenOrigin);
    }
    private boolean awaitsCompletion(NativeVoiceQueue.Item item) {
        if (active == null || !item.event.equals("turn.completed")) return false;
        if (waitingForUpdate()) return active.firstUpdate.matches(item);
        // A silent completion can arrive while the send receipt is still in flight.
        NativeVoiceFirstUpdate pending = phase.equals("submitting") ? expectedFirstUpdate(active) : null;
        return pending != null && pending.matches(item);
    }
    private boolean waitingForUpdate() {
        return active != null && active.firstUpdate != null && active.notification == null;
    }
    private void expireFirstUpdate(NativeVoiceFirstUpdate update) {
        if (active == null || active.firstUpdate != update || update.started) return;
        if (waitingForUpdate()) { finishItem(active); return; }
        // Physical output may beat its notification to this handler. Never interrupt speech already playing.
        noteSubmitted(active);
        if (active.outputSubmitted) return;
        if (active.notification.opening()) { retireOpening(active.notification.early, false); return; }
        // A timeout or navigation is not an explicit skip. Return unheard speech to the
        // FIFO without marking it drained or scheduling an extra automatic recording.
        Active item = active;
        if (item.speechRequest != null) item.speechRequest.cancel();
        if (eligible(item.notification) && queue.returnFirstUpdate(item.notification, update)) {
            item.ttsId = null;
            item.notification = null;
        }
        finishItem(item);
    }
    private Active continuousRecording(ContinuousTarget target, ListenOrigin origin, WidgetCommand command) {
        Active next = new Active(target.threadId, target.title);
        next.continuous = true;
        next.speechOnlyLoop = target.speechOnly;
        next.widgetOrigin = command != null || target.speechOnly;
        next.widgetCommand = command;
        next.listenOrigin = origin;
        if (target.navigated) next.navigation = new Navigation();
        else next.rearmRetries = CONTINUOUS_RETRIES;
        next.manualInputValidation = true; next.manualClientRequired = true;
        next.listenInputRevision = target.inputRevision;
        return next;
    }
    private void startContinuousRecording(ContinuousTarget target, ListenOrigin origin, String monitorId, WidgetCommand command) {
        // Already queued speech can run back-to-back without starting a microphone or cue between replies.
        if (origin != ListenOrigin.EXPLICIT && conversationalListening() && !composerSubmissionPlaybackBlocked()) {
            NativeVoiceQueue.Item playback;
            while ((playback = nextPlayback(true)) != null) {
                if (monitorId != null) { audio.finishPlayback(monitorId, false); monitorId = null; }
                if (startPlayback(playback, target, null)) return;
            }
        }
        Active next = continuousRecording(target, origin, command);
        next.monitorId = monitorId;
        activate(next);
        validateTarget(next, false);
    }
    private void closeRecordingTransport(Active item) {
        if (item.recognitionTransport != null) item.recognitionTransport.close();
        item.recognitionTransport = null;
    }
    private void stopRecognition(Active item) {
        if (item.inputTrace != null) item.inputTrace.stop("stopped");
        cancelInputContext(item);
        item.captureId = null;
        if (captureOwner == item) captureOwner = null;
        audio.stop();
        if (item.recording != null) item.recording.discard();
        if (item.recordingId != null && item.admission == null) discardStoredRecording(item.recordingBinding, item.recordingId);
        closeRecordingTransport(item);
        item.recording = null; item.capturePolicy = null;
    }
    private void stopInteraction() {
        clientActions.clear(); inputSubmissionContext = new Object();
        Active item = active;
        if (item != null) closeSummaryListen(item.notification);
        if (item != null && (item.recoveryRecognition || item.recoverySend)) {
            cancelActive(true, "stopped"); drain();
        } else if (item != null && item.recording != null && item.admission == null) {
            stopRecognition(item);
            recognitionCompletionCue(item, false, () -> { cancelActive(true, "stopped"); drain(); });
        } else { cancelActive(true, "stopped"); drain(); }
    }
    private void failActive(String code) {
        Active item = active;
        if (item != null && item.inputTrace != null) item.inputTrace.stop(code);
        if (item != null && waitingBeforeAudio(item)) {
            if (code.equals("recognition_capture_timeout") && item.readyValidationStarted) abortBeforeAudio(item, code, true, true);
            else failBeforeAudio(item, code);
            return;
        }
        if (item != null && item.widgetCommand != null) item.widgetCommand.feedback(message(code));
        if (item != null && item.recordingStart != null) { cancelRecordingStart(item, code, true); return; }
        if (item != null && item.adopted && item.recordingId != null && item.admission == null) {
            interruptRecording(item, code); return;
        }
        if (item != null && item.captureId != null) {
            stopRecognition(item);
            recognitionCompletionCue(item, false, () -> { cancelActive(false, code); report(code); drain(); });
        } else { cancelActive(false, code); report(code); drain(); }
    }
    private void recordingFailed(Active item, String reason, boolean retained) {
        if (active != item) return;
        item.recording = null; closeRecordingTransport(item);
        if (waitingBeforeAudio(item)) failBeforeAudio(item, reason);
        else if (retained || item.adopted) {
            if (item.widgetCommand != null) item.widgetCommand.feedback(message(reason));
            interruptRecording(item, reason);
        }
        else failActive(reason);
    }
    /** Operational startup failures retain their audible feedback without turning an empty held slot into recovery. */
    private void failBeforeAudio(Active item, String reason) {
        cancelInputContext(item);
        discardNoticeActions(item.notification);
        item.followUp = false; item.defaultHeld = false; item.keepListening = false; item.adopted = false;
        item.longDictationDeadline = 0; item.completedMaySubmit = false;
        if (item.preflight != null) item.preflight.cancel();
        item.preflight = null;
        if (item.recordingStart != null) { cancelRecordingStart(item, reason, true, false, true); return; }
        stopRecognition(item); beforeAudioFailureCue(item, reason);
    }
    private void beforeAudioFailureCue(Active item, String reason) {
        recognitionCompletionCue(item, false, () -> {
            if (item.widgetCommand != null) item.widgetCommand.feedback(message(reason));
            report(reason); item.stopped = true; finishItem(item);
        });
    }
    /** Settle creation before reconnect/recovery can read its slot. No microphone or input admission exists yet. */
    private void cancelRecordingStart(Active item, String reason, boolean reportFailure) {
        cancelRecordingStart(item, reason, reportFailure, false);
    }
    private void cancelRecordingStart(Active item, String reason, boolean reportFailure, boolean completePlayback) {
        cancelRecordingStart(item, reason, reportFailure, completePlayback, false);
    }
    private void cancelRecordingStart(Active item, String reason, boolean reportFailure, boolean completePlayback, boolean failureCue) {
        RecordingStart starting = item.recordingStart;
        if (active != item || starting == null || starting.cancelled) return;
        cancelInputContext(item);
        starting.cancelled = true; item.recordingStart = null; item.stopped = !failureCue;
        if (!failureCue) active = null;
        if (captureOwner == item) captureOwner = null;
        audio.stop(); closeRecordingTransport(item);
        if (item.notification != null) {
            queue.completed(item.id);
            if (!completePlayback) discardNoticeActions(item.notification);
        }
        final String owner = item.recordingBinding;
        final long generation = connectionGeneration, operation = beginDictationOperation();
        final boolean discard = reason.equals("stopped") || reason.equals("discarded") || reason.equals("skipped") ||
            reason.equals("superseded_by_input") || reason.equals("ineligible") || item.automaticStart ||
            item.interrupted() && reason.equals("audio_focus_lost");
        Active replacement = starting.replacement;
        if (replacement != null) { activate(replacement); phase = "validating"; }
        else phase = failureCue ? "recognizing" : sessionStarted ? "idle" : "off";
        publish();
        dictationWork(() -> {
            if (starting.journal == null) return null;
            // No transport or microphone ran. Settlement can remove empty creation without an interruption write.
            return dictations.settleInterruption(owner, item.recordingId);
        }, (record, error) -> {
            if (generation != connectionGeneration || !Objects.equals(owner, binding)) return;
            if (error != null) {
                // A terminal marker may already have committed. Reconcile that boundary before showing recovery.
                if (retainedDictation != null && retainedDictation.id.equals(item.recordingId) && retainedDictation.empty()) retainedDictation = null;
                if (replacement != null && active == replacement) cancelActive(false, "stopped", false);
                dictationStorageError = true; report(code(error));
                restoreDictation(generation, () -> {
                    endDictationOperation(operation);
                    if (failureCue && active == item && !item.stopped) { beforeAudioFailureCue(item, reason); return; }
                    if (completePlayback && item.notification != null) clientReplyDrained(item.id);
                    publish(); drain();
                });
                return;
            }
            endDictationOperation(operation);
            if (record != null) acceptDictation(record);
            if (failureCue) {
                if (active == item && !item.stopped) beforeAudioFailureCue(item, reason);
                return;
            }
            if (replacement != null && active == replacement) {
                if (canListen() && !blockingDictation() && !defaultHeldBlocked()) validateTarget(replacement, false);
                else finishItem(replacement);
                return;
            }
            if (reportFailure && item.widgetCommand != null) item.widgetCommand.feedback(message(reason));
            if (reportFailure || !discard && starting.adopted != null) report(reason);
            if (completePlayback && item.notification != null) clientReplyDrained(item.id);
            publish(); drain();
        });
    }
    /** Stops physical work immediately; the serialized writer publishes the preserved draft when durable. */
    private void interruptRecording(Active item, String reason) {
        if (active != item || item.stopped) return;
        if (item.inputTrace != null) item.inputTrace.stop(reason);
        cancelInputContext(item);
        if (discardedDictations.contains(item.recordingBinding + "\n" + item.recordingId)) {
            cancelActive(false, "stopped"); drain(); return;
        }
        final String owner = item.recordingBinding, id = item.recordingId;
        final long generation = connectionGeneration;
        item.completedMaySubmit = false; item.longDictationDeadline = 0;
        synchronized (item.captureLock) { item.captureStopping = true; }
        if (captureOwner == item) captureOwner = null;
        audio.stop();
        if (item.preflight != null) item.preflight.cancel();
        boolean switching = "audio_mode_changed".equals(reason);
        boolean saveSend = switching && item.finishReason == NativeVoiceRecording.FinishReason.SEND;
        if (item.recording != null) {
            if (saveSend) item.recording.retainOnInterrupt();
            item.recording.interrupt(reason);
        }
        closeRecordingTransport(item);
        item.recording = null; item.captureId = null; item.stopped = true;
        if (item.notification != null) { queue.completed(item.id); discardNoticeActions(item.notification); }
        active = null;
        if (item.record != null && item.record.adopted) acceptDictation(item.record);
        final long operation = beginDictationOperation();
        phase = settings.active() && sessionStarted ? "recordingRecovery" : "off";
        if (!switching && !reason.equals("audio_focus_lost") && !reason.equals("voice_off") && !reason.equals("connection_changed") &&
            !reason.equals("service_stopped") && sessionStarted && settings.flag("recognitionCues"))
            audio.cue(UUID.randomUUID().toString(), NativeVoiceCue.Kind.FAILURE, settings.number("cueGain"));
        if (!switching) report(reason);
        publish();
        if (id == null || owner == null) { endDictationOperation(operation); publish(); return; }
        dictationWork(() -> {
            NativeDictationStore.Recording saved = dictations.settleInterruption(owner, id);
            // Recognition may have completed on the writer before its callback reached the runtime.
            if (saveSend && saved != null && !saved.adopted) return dictations.journal(owner, id).adopt(false);
            return saved;
        }, (record, error) -> {
            if (generation != connectionGeneration || !owner.equals(binding)) return;
            if (error != null) {
                if (retainedDictation != null && retainedDictation.id.equals(id) && retainedDictation.empty()) retainedDictation = null;
                dictationStorageError = true; report(code(error));
                restoreDictation(generation, () -> { endDictationOperation(operation); publish(); drain(); });
                return;
            }
            endDictationOperation(operation);
            if (record != null) acceptDictation(record);
            else if (retainedDictation != null && retainedDictation.id.equals(id)) retainedDictation = null;
            publish(); drain();
        });
    }
    private void recognitionCompletionCue(Active item, boolean success, Runnable done) {
        if (active != item || item.stopped) return;
        audio.stop();
        if (!settings.flag("recognitionCues")) { done.run(); return; }
        item.completionCueId = UUID.randomUUID().toString(); item.afterCompletionCue = done;
        String cue = item.completionCueId;
        phase = "recognizing"; publish();
        item.lastAudioId = cue;
        audio.cue(cue, success ? NativeVoiceCue.Kind.SUCCESS : NativeVoiceCue.Kind.FAILURE, settings.number("cueGain"));
        // Feedback is bounded and must not strand otherwise valid recognized input.
        handler.postDelayed(() -> finishCompletionCue(item, cue), 15000);
    }
    private void finishCompletionCue(Active item, String cue) {
        if (active != item || item.stopped || !cue.equals(item.completionCueId)) return;
        Runnable done = item.afterCompletionCue;
        item.completionCueId = null; item.afterCompletionCue = null;
        audio.stop(); done.run();
    }
    /** Transport and local audio failures share request ownership, including the private lookahead slot. */
    private void failSpeechRequest(Active item, String requestId, String code) {
        if (requestId.equals(item.stagedId)) {
            boolean earlyRequest = item.stagedPart != null;
            discardStaged(item);
            // An early request can still take the ordinary terminal attempt after validation.
            if (item.notification.opening()) item.releaseAfterDrain = true;
            else if (!earlyRequest) item.failureAfterDrain = code;
        } else if (item.notification != null && item.notification.opening()) {
            retireOpening(item.notification.early, false);
        } else if (item.earlyPart != null) {
            retrySealedSpeech(item);
        } else if (code.equals("empty_pcm_stream")) skipEmptySpeech(item);
        else failPlayback(item, code);
    }
    private void failPlayback(Active item, String code) {
        // A bad reply cannot revoke the reserved destination. Audio focus loss ends the session.
        if (item.resume != null && !code.equals("audio_focus_lost")) { report(code); skip(); }
        else failActive(code);
    }
    private void speechFailed(String requestId, String code) { handler.post(() -> {
        Active item = active;
        if (item == null) return;
        if (requestId.equals(item.stagedId) || requestId.equals(item.ttsId)) failSpeechRequest(item, requestId, code);
        else if (requestId.equals(item.announcementId) || requestId.equals(item.captureId)) failActive(code);
    }); }
    private void maybeCompleteRecording(Active item) {
        // Never send to the old destination, or to a newly viewed thread before its authority is confirmed.
        if (active != item || item.stopped || item.navigation != null || !item.completionReceived || !item.finishIntentSaved) return;
        String text = item.completedText;
        boolean detectedSpeech = item.capturePolicy != null && item.capturePolicy.sawSpeech();
        item.recording = null; closeRecordingTransport(item);
        item.captureId = null; item.capturePolicy = null;
        item.reconnecting = false;
        if (!item.completedMaySubmit || item.finishReason == NativeVoiceRecording.FinishReason.TIMEOUT) {
            finishItem(item); return;
        }
        boolean explicit = item.finishReason == NativeVoiceRecording.FinishReason.SEND;
        boolean empty = blank(text);
        if ((explicit || item.interrupted()) && empty) {
            // A false interruption during continuous playback resumes the already reserved listen.
            // An ordinary blank interruption never starts a new recording on its own.
            if (!explicit && item.continuous) item.resume = item.interruptedResume;
            discardStoredRecording(item.recordingBinding, item.recordingId); finishItem(item); return;
        }
        if (item.finishReason == NativeVoiceRecording.FinishReason.AUTOMATIC && detectedSpeech &&
            !item.keepListening && empty && (item.continuous || item.blankRetryOf == null)) {
            item.blankRetryOf = item.lastAudioId;
            if (!audio.prepareCaptureRetry(item.blankRetryOf)) { cancelActive(false, "audio_focus_lost"); drain(); return; }
            // A running agent may have finished while we listened. Only new input supersedes manual dictation.
            item.manualActivityToken = null;
            if (item.continuous && item.nextThreadId != null) {
                item.targetId = item.nextThreadId; item.targetTitle = item.nextThreadTitle;
                item.nextThreadId = null; item.nextThreadTitle = null;
                item.listenInputRevision = -1; item.listenSourceTurnId = null;
                item.navigation = new Navigation();
                startNavigationDeadline(item);
            }
            // A completed, unadopted blank has no admission or draft. Dropping its ID below
            // invalidates late callbacks without keeping a discarded ID for every retry.
            if (item.adopted) discardStoredRecording(item.recordingBinding, item.recordingId);
            else discardRecordingFiles(item.recordingBinding, item.recordingId, connectionGeneration);
            item.recordingId = null;
            arm(item);
            return;
        }
        boolean usable = !empty &&
            !(item.recordingSettings.flag("recognizeStopCommand") && !explicit && NativeVoiceQueue.isStopCommand(text));
        // Final text is independent of subsequent provider/credential changes and feedback playback.
        item.recognitionFinalized = usable;
        recognitionCompletionCue(item, usable, () -> {
            if (!usable) {
                discardStoredRecording(item.recordingBinding, item.recordingId); finishItem(item);
            } else finalizeRecognition(item, text, item.frozenSteer);
        });
    }
    private void noteSubmitted(Active item) {
        if (!audio.submitted(item.lastAudioId)) return;
        lastOutputOwner = item.id;
        if (!item.lastAudioId.equals(item.ttsId)) return;
        item.outputSubmitted = true;
        if (item.earlyPart != null && audio.physicallyDrained(item.ttsId)) item.notification.early.drained(item.earlyPart);
    }
    public void playbackSubmitted(String requestId) { handler.post(() -> {
        Active item = active;
        if (item == null || item.stopped) return;
        if (requestId.equals(item.ttsId)) {
            item.outputSubmitted = true; lastOutputOwner = item.id;
            if (item.firstUpdate != null) item.firstUpdate.started = true;
            phase = "speaking"; publish();
        } else if (requestId.equals(item.announcementId) || requestId.equals(item.cueId) || requestId.equals(item.completionCueId))
            lastOutputOwner = item.id;
    }); }
    public void playbackStarted(String requestId) { handler.post(() -> {
        if (active != null && !active.stopped && requestId.equals(active.ttsId)) {
            diagnostics.playbackControls(settings.flag("headsetControls"), settings.flag("autoListen"),
                settings.flag("interruptByVoice"), active.resume != null);
            traceActive(NativeVoiceDiagnostics.Event.PLAYBACK_STARTED, active, null);
        }
    }); }
    public void drained(String requestId) { handler.post(() -> {
        if (active == null) return;
        if (requestId.equals(active.announcementId)) { Active item = active; item.announcementId = null; arm(item); }
        else if (requestId.equals(active.completionCueId)) finishCompletionCue(active, requestId);
        else if (requestId.equals(active.cueId)) capture(active);
        else if (requestId.equals(active.ttsId)) {
            traceActive(NativeVoiceDiagnostics.Event.PLAYBACK_DRAINED, active, null);
            advanceSpeech(active);
        }
    }); }
    public void inputRoute(String requestId, int deviceType, int source) {
        Active item = captureOwner;
        if (item != null && requestId.equals(item.captureId) && item.inputTrace != null)
            item.inputTrace.event("android_device_type_" + deviceType + "_audio_source_" + source);
    }
    public void captureStarted(String requestId) { handler.post(() -> {
        if (active == null || !requestId.equals(active.captureId) || !phase.equals("arming")) return;
        active.monitorId = null;
        phase = "listening"; publish();
        Active item = active;
        if (item.inputTrace != null) item.inputTrace.event("microphone_started");
        synchronized (item.captureLock) { item.lastPcmElapsed = SystemClock.elapsedRealtime(); }
        captureWatchdog(item, requestId);
        // An audible item may have arrived during validation, the start cue or recorder startup.
        drain();
    }); }
    private void captureWatchdog(Active item, String captureId) {
        handler.postDelayed(() -> {
            if (active != item || item.stopped || !captureId.equals(item.captureId) || item.captureStopping) return;
            long elapsed;
            synchronized (item.captureLock) { elapsed = SystemClock.elapsedRealtime() - item.lastPcmElapsed; }
            if (elapsed >= 5000) failActive("recognition_capture_timeout");
            else captureWatchdog(item, captureId);
        }, 1000);
    }
    public void captured(String requestId, byte[] pcm) {
        Active item = captureOwner;
        if (item == null || !requestId.equals(item.captureId)) return;
        synchronized (item.captureLock) {
            NativeVoiceRecording recording = item.recording;
            NativeVoiceCapturePolicy capturePolicy = item.capturePolicy;
            if (item.captureStopping || item.endpointReached || recording == null || capturePolicy == null) return;
            long now = SystemClock.elapsedRealtime(); item.lastPcmElapsed = now;
            if (item.longDictationDeadline > 0 && now >= item.longDictationDeadline) {
                item.endpointReached = true;
                handler.post(() -> { if (active == item) finishCapture(item, NativeVoiceRecording.FinishReason.TIMEOUT); });
                return;
            }
            NativeVoiceCapturePolicy.End end;
            long before = capturePolicy.samples();
            boolean hadSpeech = capturePolicy.sawSpeech();
            try { end = capturePolicy.accept(pcm); }
            catch (IllegalArgumentException | IllegalStateException error) {
                item.endpointReached = true; handler.post(() -> { if (active == item) failActive("microphone_format_unavailable"); }); return;
            }
            int accepted = (int) (capturePolicy.samples() - before) * 2;
            if (item.inputTrace != null) {
                item.inputTrace.pcm(pcm, accepted);
                if (end != NativeVoiceCapturePolicy.End.CONTINUE) item.inputTrace.stop(end.name());
            }
            if (accepted > 0 && !recording.accept(accepted == pcm.length ? pcm : Arrays.copyOf(pcm, accepted))) return;
            if (!hadSpeech && capturePolicy.sawSpeech() && end == NativeVoiceCapturePolicy.End.CONTINUE) {
                handler.post(() -> {
                    if (active == item && !item.stopped && requestId.equals(item.captureId) &&
                        !item.captureStopping && !item.endpointReached && phase.equals("listening")) publish();
                });
            }
            if (end != NativeVoiceCapturePolicy.End.CONTINUE) {
                item.endpointReached = true; item.endpoint = end;
                handler.post(() -> {
                    if (active != item || item.stopped) return;
                    if (end == NativeVoiceCapturePolicy.End.NO_SPEECH && !item.adopted) finishNoSpeech(item);
                    else finishCapture(item, NativeVoiceRecording.FinishReason.AUTOMATIC);
                });
            }
        }
    }
    public void captureEnded(String requestId) { handler.post(() -> {
        if (active == null || !requestId.equals(active.captureId)) return;
        Active item = active;
        if (item.inputTrace != null) {
            item.inputTrace.stop("microphone_ended");
            item.inputTrace.event("microphone_ended");
        }
        if (!item.captureStopping) {
            if (!item.adopted && item.capturePolicy != null && !item.capturePolicy.sawSpeech()) { finishNoSpeech(item); return; }
            finishCapture(item, NativeVoiceRecording.FinishReason.AUTOMATIC);
        }
        item.captureEnded = true; captureOwner = null; item.captureId = null;
        finishCapturedRecording(item);
    }); }
    private void finishCapture(Active item, NativeVoiceRecording.FinishReason reason) {
        finishCapture(item, reason, null);
    }
    private void finishCapture(Active item, NativeVoiceRecording.FinishReason reason, Feedback bar) {
        if (active != item || item.stopped) return;
        synchronized (item.captureLock) {
            if (reason == NativeVoiceRecording.FinishReason.SEND) {
                if (item.finishReason == reason || automaticallyFinishingSpeech(item)) return;
                String blocked = sendRecordingBlockedReason();
                if (blocked != null) throw new IllegalStateException(blocked);
            }
            if (item.captureStopping || item.recording == null) return;
            item.monitorId = null; // Buffered speech can reach its endpoint before captureStarted.
            item.captureStopping = true; item.finishReason = reason;
            if (item.inputTrace != null) item.inputTrace.stop(reason.name());
            item.recording.beginFinish(reason);
            // Only the winning finish can override the live Chat route. Keep the start origin intact.
            item.overlayAtFinish = bar == null ? expandedOverlay : bar;
            item.overlaySession = attachedSessionId;
            item.speechOnlyFinish = item.speechOnlyLoop || item.overlayAtFinish != null;
        }
        // Navigation can leave captured speech on a different thread from the visible composer.
        boolean visible = freezeComposerRoute(item);
        boolean sameComposer = visible && foregroundModeKnown && !item.retargetPending &&
            item.targetId.equals(foregroundThread);
        boolean preferSteer = item.interrupted() && !sameComposer
            ? item.targetId.equals(item.noticeThread) && item.interruptedSteer
            : composerMode.equals("steer") && (!item.continuous || sameComposer);
        boolean followComposer = item.recordingSettings.flag("followComposerMode");
        item.frozenSteer = followComposer && preferSteer;
        item.frozenOrigin = originId; item.mutationId = UUID.randomUUID().toString();
        // Hiding the app removes the live composer. Navigation after speech still queues
        // the original message and reserves the newly viewed thread for the next one.
        if (followComposer && item.continuous && !visible && !item.interrupted() &&
            !item.retargetPending && item.nextThreadId == null && reason != NativeVoiceRecording.FinishReason.TIMEOUT) {
            String id = item.recordingId;
            Call request = readDeliveryPreference(item.targetId, steer -> resolveBackgroundPreference(item, id, steer));
            item.deliveryPreferenceRequest = request;
            handler.postDelayed(() -> {
                if (item.deliveryPreferenceRequest != request) return;
                request.cancel();
                resolveBackgroundPreference(item, id, false);
            }, 2000);
        }
        phase = "recognizing"; publish();
        String captureId = item.captureId, recordingId = item.recordingId;
        if (captureId != null) audio.finishRecord(captureId);
        else { item.captureEnded = true; finishCapturedRecording(item); }
        handler.postDelayed(() -> {
            if (ownsRecording(item, recordingId) && !item.captureEnded) interruptRecording(item, "recognition_capture_timeout");
        }, 5000);
    }
    private void finishCapturedRecording(Active item) {
        if (item.recording == null || item.finishReason == null || item.finishQueued) return;
        item.finishQueued = true;
        item.recording.finish(item.finishReason);
        if (item.deliveryPreferenceRequest == null) saveFinishIntent(item);
    }
    /** Flush audio and look up the preference concurrently. Only the second completion journals the choice. */
    private void resolveBackgroundPreference(Active item, String id, boolean steer) {
        if (!ownsRecording(item, id) || item.frozenComposerGeneration != connectionGeneration ||
            item.deliveryPreferenceRequest == null) return;
        item.deliveryPreferenceRequest = null;
        item.frozenSteer = steer && item.targetId.equals(item.frozenComposerThread);
        if (item.finishQueued) saveFinishIntent(item);
    }
    private void saveFinishIntent(Active item) {
        final String id = item.recordingId;
        final boolean speechOnly = item.speechOnly();
        JSONObject preference = NativeVoiceJson.object("mode", item.frozenSteer ? "steer" : "queue", "originClientId", item.frozenOrigin);
        dictationWork(() -> dictations.finishIntent(item.recordingBinding, id, item.mutationId, preference, speechOnly), (record, error) -> {
            if (!ownsRecording(item, id)) return;
            if (error != null) { interruptRecording(item, code(error)); return; }
            item.record = record; acceptDictation(record); item.finishIntentSaved = true;
            maybeCompleteRecording(item); publish();
        });
    }
    private void finishNoSpeech(Active item) {
        stopRecognition(item);
        recognitionCompletionCue(item, false, () -> finishItem(item));
    }
    public void failed(String requestId, String reason) { handler.post(() -> {
        Active item = active;
        if (item == null) return;
        if (requestId.equals(item.monitorId) && captureOwner != item &&
            (phase.equals("validating") || phase.equals("arming"))) {
            if (!item.interrupted() && !reason.equals("audio_focus_lost") && audio.canRetryHandoff(requestId)) {
                item.monitorId = null;
                publish(); drain();
                return;
            }
            boolean reportFailure = !reason.equals("audio_focus_lost");
            if (waitingBeforeAudio(item)) abortBeforeAudio(item, reason, reportFailure, false);
            else {
                cancelActive(false, reason);
                if (reportFailure) report(reason);
                drain();
            }
            return;
        }
        if (requestId.equals(item.stagedId)) { failSpeechRequest(item, requestId, reason); return; }
        if (reason.equals("audio_focus_lost")) {
            if (requestId.equals(item.completionCueId)) {
                // Feedback cannot discard already captured text or an unrelated error awaiting reporting.
                finishCompletionCue(item, requestId);
            } else if (requestId.equals(item.ttsId) || requestId.equals(item.announcementId) ||
                       requestId.equals(item.captureId) || requestId.equals(item.cueId) ||
                       (requestId.equals(item.lastAudioId) && !speechIndependent(item))) {
                if (waitingBeforeAudio(item)) { cancelActive(false, reason); drain(); }
                else if (item.adopted && item.recordingId != null) {
                    if (!item.captureEnded) interruptRecording(item, reason);
                } else { cancelActive(false, reason); drain(); }
            }
            return;
        }
        if (requestId.equals(item.completionCueId)) { finishCompletionCue(item, requestId); return; }
        if (requestId.equals(item.announcementId)) { failActive(reason); return; }
        if (requestId.equals(item.ttsId)) failSpeechRequest(item, requestId, reason);
        else if (requestId.equals(item.captureId) || requestId.equals(item.cueId)) failActive(reason);
    }); }
    /** A failed in-flight early physical request gets the authoritative ordinary attempt at seal. */
    private void retrySealedSpeech(Active item) {
        if (item.speechRequest != null) item.speechRequest.cancel();
        clearSpeechTimeout(item); discardStaged(item); audio.stop(); noteSubmitted(item);
        item.speechRequest = null; item.ttsId = null; item.earlyPart = null;
        speakChunk(item);
    }
    private void skipEmptySpeech(Active item) {
        clearSpeechTimeout(item); discardStaged(item);
        if (item.speechRequest != null) item.speechRequest.cancel();
        traceActive(NativeVoiceDiagnostics.Event.PLAYBACK_STOPPED, item, "empty_pcm_stream");
        item.speechRequest = null; item.ttsId = null; audio.stop(); item.chunk++; speakChunk(item);
    }
    private void finalizeRecognition(Active item, String text, boolean steer) {
        if (active != item) return;
        if (NativeVoiceJson.bytes(text) > NativeDictationStore.MAX_TEXT_BYTES) { failActive("recognized_text_too_large"); return; }
        final String target = item.targetId;
        final long generation = connectionGeneration;
        phase = "submitting"; publish();
        if (item.composerHandoff != null) return;
        if (item.frozenComposerContext == null && item.record != null && item.record.request != null) {
            prepareAdmission(item, target, text, item.frozenOrigin, item.record.request.optJSONObject("runningPolicy")); return;
        }
        // Another client can submit while we record. Match an update against the revision immediately
        // before admission, sharing the Steer lookup and leaving ordinary sends independent of it.
        boolean needsRevision = shouldWaitForUpdate(item);
        item.listenInputRevision = -1;
        boolean needsSteer = steer && item.frozenComposerContext == null;
        if (!needsRevision && !needsSteer) { deliverRecognition(item, text, steer, null); return; }
        item.inputContextRequest = http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(target) + "/input-context", null,
            (status, value, failure) -> handler.post(() -> {
                if (active != item || item.stopped || generation != connectionGeneration || item.inputContextRequest == null) return;
                item.inputContextRequest = null;
                if (authenticationLost(status, generation)) return;
                if (status != 200 || value == null || !target.equals(value.optString("threadId"))) {
                    if (needsSteer) failActive("target_unavailable");
                    else deliverRecognition(item, text, steer, null);
                    return;
                }
                try { NativeVoiceProtocol.inputContext(value); }
                catch (IllegalArgumentException error) {
                    if (needsSteer) failActive("invalid_input_context");
                    else deliverRecognition(item, text, steer, null);
                    return;
                }
                rememberListenContext(item, value);
                deliverRecognition(item, text, steer, value.optJSONObject("steer"));
            }));
        if (!needsSteer) {
            // An optional update must not leave a recognized message waiting on the network.
            Call lookup = item.inputContextRequest;
            handler.postDelayed(() -> {
                if (active != item || item.stopped || generation != connectionGeneration || item.inputContextRequest != lookup) return;
                cancelInputContext(item);
                deliverRecognition(item, text, steer, null);
            }, 2000);
        }
    }
    private void deliverRecognition(Active item, String text, boolean steer, JSONObject targetSteer) {
        if (item.frozenComposerContext != null) { offerComposerHandoff(item, text, steer); return; }
        JSONObject policy = NativeVoiceJson.object("mode", "queue");
        if (steer && targetSteer != null && targetSteer.optString("availability").equals("available") && targetSteer.optJSONObject("target") != null)
            policy = NativeVoiceJson.object("mode", "steer", "target", targetSteer.optJSONObject("target"), "onUnavailable", "queue");
        prepareAdmission(item, item.targetId, text, item.frozenOrigin, policy);
    }
    /** Use one visibility snapshot for both the draft handoff and the delivery preference. */
    private boolean freezeComposerRoute(Active item) {
        item.frozenComposerGeneration = connectionGeneration;
        item.frozenComposerThread = item.targetId;
        Object context = composerVisibilityContext;
        boolean appVisible = nativeVisible;
        // A detected sound must never send a draft or attachments from the visible composer.
        item.frozenComposerContext = !item.speechOnly() && !item.interrupted() && NativeVoiceComposerHandoff.eligible(appVisible, foregroundVisible,
            foregroundComposerAvailable, foregroundThread, item.targetId) ? context : null;
        traceComposer(NativeVoiceDiagnostics.ComposerEvent.RECORDING_ROUTE_SELECTED, item);
        return appVisible && foregroundVisible;
    }
    /** The route was frozen before recognition completed; a declined offer never submits speech alone. */
    private void offerComposerHandoff(Active item, String text, boolean steer) {
        final NativeVoiceComposerHandoff offer = new NativeVoiceComposerHandoff(UUID.randomUUID().toString(),
            item.recordingBinding, item.frozenComposerGeneration, item.frozenComposerContext, item.recordingId, item.frozenComposerThread, text, steer);
        item.composerHandoff = offer;
        // Existing saved-recording ownership preserves the raw transcript if the UI cannot adopt the complete draft.
        item.adopted = true;
        dictationWork(() -> dictations.journal(offer.binding, offer.recordingId).adopt(false), (record, error) -> {
            if (!ownsRecording(item, offer.recordingId) || item.composerHandoff != offer) return;
            if (error != null) { interruptRecording(item, code(error)); return; }
            item.record = record; acceptDictation(record);
            if (!offer.threadId.equals(item.targetId) ||
                    !offer.current(binding, connectionGeneration, composerVisibilityContext, nativeVisible, foregroundVisible)) {
                declineComposerHandoff(item); return;
            }
            final JSONObject event = NativeVoiceJson.object("profileId", profileId, "serverOrigin", origin, "identity", identity,
                "connectionGeneration", offer.generation, "handoffId", offer.id, "recordingId", offer.recordingId,
                "threadId", offer.threadId, "text", offer.text, "mode", offer.mode);
            final List<Observer> recipients = new ArrayList<>(observers);
            traceComposer(NativeVoiceDiagnostics.ComposerEvent.HANDOFF_OFFERED, item);
            publish();
            main.post(() -> {
                JSONObject current = state, foreground = current.optJSONObject("foreground"), currentActive = current.optJSONObject("active");
                JSONObject currentRecording = currentActive == null ? null : currentActive.optJSONObject("recording");
                if (offer.context != composerVisibilityContext || !nativeVisible ||
                    current.optLong("connectionGeneration", -1) != offer.generation ||
                    !event.optString("profileId").equals(current.optString("profileId")) ||
                    !event.optString("serverOrigin").equals(current.optString("serverOrigin")) ||
                    !event.optString("identity").equals(current.optString("identity")) || foreground == null ||
                    !foreground.optBoolean("visible") || currentActive == null || currentRecording == null ||
                    !current.optString("phase").equals("submitting") || !offer.threadId.equals(currentActive.optString("recognitionThreadId")) ||
                    !offer.recordingId.equals(currentRecording.optString("id")) || !item.id.equals(currentActive.optString("id"))) return;
                for (Observer observer : recipients) if (observers.contains(observer)) observer.event("composerHandoff", event);
            });
            // A WebView that disappears before claiming leaves ordinary, explicit recording recovery.
            handler.postDelayed(() -> {
                if (active == item && item.composerHandoff == offer && !offer.claimed && !offer.finished)
                    declineComposerHandoff(item);
            }, 15000);
        });
    }
    private Active requireComposerHandoff(String id) {
        Active item = active;
        if (item == null || item.stopped || item.composerHandoff == null || !id.equals(item.composerHandoff.id))
            throw new IllegalStateException("composer_handoff_changed");
        return item;
    }
    private void claimComposerHandoff(JSONObject args) {
        NativeVoiceJson.keys(args, "handoffId");
        Active item = requireComposerHandoff(NativeVoiceJson.string(args, "handoffId", 160));
        if (!item.composerHandoff.threadId.equals(item.targetId)) throw new IllegalStateException("composer_handoff_unavailable");
        item.composerHandoff.claim(binding, connectionGeneration, composerVisibilityContext, nativeVisible, foregroundVisible);
        traceComposer(NativeVoiceDiagnostics.ComposerEvent.HANDOFF_CLAIMED, item);
        claimedComposerHandoffs.put(item.composerHandoff.id, item);
        composerSubmissions.claim(item.composerHandoff, composerSubmissionClock.getAsLong());
        composerSubmissionScheduler.schedule(() -> {
            if (expireComposerSubmissions(composerSubmissionClock.getAsLong())) drain();
        }, NativeVoiceComposerSubmissions.TIMEOUT_MS);
        if (retainedDictation != null && item.recordingId.equals(retainedDictation.id)) retainedDictation = null;
    }
    /** The captured handoff ID plus its generation can settle only that reservation's original recording. */
    private boolean settlesOriginalComposerClaim(JSONObject args, long generation) {
        Object id = args.opt("handoffId");
        Active item = id instanceof String ? claimedComposerHandoffs.get(id) : null;
        return item != null && item.composerHandoff.claimed && !item.composerHandoff.finished && item.composerHandoff.generation == generation;
    }
    private void completeComposerHandoff(JSONObject args, long expectedGeneration) {
        NativeVoiceJson.keys(args, "handoffId", "outcome", "submissionPending", "message");
        String id = NativeVoiceJson.string(args, "handoffId", 160), outcome = NativeVoiceJson.string(args, "outcome", 16);
        if (!outcome.equals("accepted") && !outcome.equals("declined")) throw new NativeVoiceJson.InvalidFieldException("outcome");
        boolean submissionPending = NativeVoiceJson.bool(args, "submissionPending");
        if (submissionPending && !outcome.equals("accepted")) throw new NativeVoiceJson.InvalidFieldException("submissionPending");
        String detail = NativeVoiceJson.nullableString(args, "message", 1024);
        Active item = claimedComposerHandoffs.get(id);
        boolean originalClaim = item != null;
        if (!originalClaim) item = requireComposerHandoff(id);
        item.composerHandoff.complete(originalClaim ? item.composerHandoff.binding : binding, expectedGeneration, outcome.equals("accepted"));
        claimedComposerHandoffs.remove(id);
        if (!submissionPending) composerSubmissions.release(id, expectedGeneration);
        if (outcome.equals("accepted")) {
            traceComposer(NativeVoiceDiagnostics.ComposerEvent.HANDOFF_ACCEPTED, item);
            discardStoredRecording(item.recordingBinding, item.recordingId, expectedGeneration);
            if (active == item && item.continuous && submissionPending) {
                // The composer owns the text. Keep only the cancellable slot until this attempt settles.
                item.record = null; item.adopted = false; item.defaultHeld = false;
                publish();
            } else if (active == item) finishItem(item);
            else { publish(); if (Objects.equals(item.recordingBinding, binding) && expectedGeneration == connectionGeneration) drain(); }
        } else {
            declineComposerHandoff(item, detail);
        }
    }
    private void declineComposerHandoff(Active item) {
        declineComposerHandoff(item, null);
    }
    private void declineComposerHandoff(Active item, String detail) {
        traceComposer(NativeVoiceDiagnostics.ComposerEvent.HANDOFF_DECLINED, item);
        item.composerHandoff.finished = true;
        claimedComposerHandoffs.remove(item.composerHandoff.id);
        composerSubmissions.release(item.composerHandoff.id, item.composerHandoff.generation);
        acceptDictation(item.record);
        if (active == item) finishItem(item); else publish();
        if (Objects.equals(item.recordingBinding, binding)) report("composer_handoff_unavailable", detail);
    }
    /** Settlement releases playback in every case. Only confirmed admission can reopen the mic. */
    private void settleComposerSubmission(JSONObject args, long expectedGeneration) {
        NativeVoiceJson.keys(args, "handoffId", "admittedMode");
        if (!args.has("admittedMode")) throw new NativeVoiceJson.InvalidFieldException("admittedMode");
        String admittedMode = args.isNull("admittedMode") ? null : NativeVoiceProtocol.choice(args, "admittedMode", "submit", "queue", "steer");
        String id = NativeVoiceJson.string(args, "handoffId", 160);
        // Repair an ownership command lost before native received it. This is not a second sender:
        // only the original claimed recording is retired, even after its presentation hold expired.
        if (settlesOriginalComposerClaim(args, expectedGeneration)) {
            completeComposerHandoff(NativeVoiceJson.object("handoffId", id, "outcome", "accepted", "submissionPending", false), expectedGeneration);
            return;
        }
        if (expireComposerSubmissions(composerSubmissionClock.getAsLong())) drain();
        NativeVoiceComposerSubmissions.Hold hold = composerSubmissions.release(id, expectedGeneration);
        if (hold == null || !hold.current(binding, connectionGeneration)) return;
        if (active != null && active.composerHandoff != null && active.composerHandoff.finished && id.equals(active.composerHandoff.id))
            finishItem(active, admittedMode);
        else drain();
    }
    private boolean composerSubmissionPlaybackBlocked() {
        if (expireComposerSubmissions(composerSubmissionClock.getAsLong())) {
            // Expiry may be noticed by a deferred-action callback instead of drain/the watchdog.
            // Queue a drain after that callback, but never carry it into a different connection.
            final String owner = binding;
            final long generation = connectionGeneration;
            handler.post(() -> {
                if (generation == connectionGeneration && Objects.equals(owner, binding)) drain();
            });
        }
        return composerSubmissions.blocks(binding, connectionGeneration);
    }
    private boolean expireComposerSubmissions(long now) {
        boolean released = false;
        for (NativeVoiceComposerSubmissions.Hold hold : composerSubmissions.expire(now)) {
            if (!hold.current(binding, connectionGeneration)) continue;
            released = true;
            // A missing ownership acknowledgement must not leave the active slot occupied forever,
            // nor return speech the composer may already own to native recovery or submission.
            if (active != null && active.composerHandoff != null && hold.id.equals(active.composerHandoff.id))
                cancelActive(false, "composer_submission_uncertain");
            report("composer_submission_uncertain");
        }
        return released;
    }
    private void prepareAdmission(Active item, String target, String text, String originId, JSONObject policy) {
        if (active != item || binding == null) return;
        traceComposer(NativeVoiceDiagnostics.ComposerEvent.NATIVE_SUBMISSION_STARTED, item);
        final String owner = item.recordingBinding, id = item.mutationId, recordingId = item.recordingId;
        final long generation = connectionGeneration;
        JSONObject request = item.record != null && item.record.request != null ? item.record.request :
            NativeVoiceJson.object("mutationId", id, "text", text, "origin", NativeVoiceJson.object("clientId", originId), "runningPolicy", policy);
        dictationWork(() -> dictations.saveFinalRequest(owner, recordingId, request), (record, error) -> {
            if (!ownsRecording(item, recordingId) || generation != connectionGeneration) return;
            if (error != null) { failActive(code(error)); return; }
            item.record = record; acceptDictation(record);
            JSONObject entry = dictationEntry(record);
            try { saveEntry(owner, entry); item.admission = entry; }
            catch (Exception failure) { failActive(code(failure)); return; }
            if (!record.adopted) {
                // The journal now owns the complete request; ordinary capture has no saved-dictation lifecycle.
                discardStoredRecording(owner, recordingId);
                submit(owner, origin, credential, entry, false); return;
            }
            final String admissionKey = owner + "\n" + id;
            preparingAdmissions.add(admissionKey);
            dictationWork(() -> dictations.markHandedOff(owner, recordingId), (handedOff, failure) -> {
                preparingAdmissions.remove(admissionKey);
                if (failure != null) {
                    if (active == item) { item.admission = null; failActive(code(failure)); }
                    return;
                }
                acceptDictation(handedOff);
                if (generation != connectionGeneration || !item.completeAdmissionAfterSwitch && !ownsRecording(item, recordingId)) {
                    if (generation == connectionGeneration) recoverOutstanding();
                    publish(); return;
                }
                item.record = handedOff;
                submit(owner, origin, credential, entry, false);
            });
        });
    }
    private interface StoreAction<T> { T run() throws Exception; }
    /** Disk/encryption are serialized away from both the microphone thread and runtime actor. */
    private <T> void dictationWork(StoreAction<T> work, BiConsumer<T, Exception> done) {
        dictations.executor().execute(() -> {
            T result = null; Exception failure = null;
            try { result = work.run(); } catch (Exception error) { failure = error; }
            final T value = result; final Exception error = failure;
            handler.post(() -> done.accept(value, error));
        });
    }
    private long beginDictationOperation() { dictationOperationPending = true; return ++dictationOperationRevision; }
    private void endDictationOperation(long revision) { if (revision == dictationOperationRevision) dictationOperationPending = false; }
    private boolean savedDictationBlocks() {
        return retainedDictation != null && !retainedDictation.handedOff && linkedAdmissionSummary(retainedDictation) == null;
    }
    private boolean recordingBusy() {
        return active != null && active.recordingId != null && active.admission == null &&
            (!active.captureEnded || active.recording != null) || dictationOperationPending;
    }
    private boolean blockingDictation() {
        return dictationLoading || dictationOperationPending || dictationStorageError || savedDictationBlocks();
    }
    private String clientListenBlockedReason() {
        if (dictationStorageError) return "dictation_storage_unavailable";
        if (dictationLoading || dictationOperationPending) return "recording_operation_pending";
        if (active != null && (active.adopted || active.defaultHeld)) return "voice_busy";
        return "saved_recording_pending";
    }
    private boolean defaultHeldBlocked() { return settings.flag("keepListeningByDefault") && retainedDictation != null; }
    private void acceptDictation(NativeDictationStore.Recording record) {
        if (record == null || !record.adopted || !Objects.equals(binding, record.binding) ||
            discardedDictations.contains(record.binding + "\n" + record.id)) return;
        if (composerOwnsRecording(record)) return;
        if (retainedDictation == null || retainedDictation.id.equals(record.id) && retainedDictation.revision <= record.revision)
            retainedDictation = record;
    }
    private boolean composerOwnsRecording(NativeDictationStore.Recording record) {
        for (Active pending : claimedComposerHandoffs.values())
            if (record.binding.equals(pending.recordingBinding) && record.id.equals(pending.recordingId)) return true;
        return false;
    }
    private void discardStoredRecording(String owner, String id) {
        discardStoredRecording(owner, id, connectionGeneration);
    }
    private void discardStoredRecording(String owner, String id, long generation) {
        if (owner == null || id == null) return;
        discardedDictations.add(owner + "\n" + id);
        if (retainedDictation != null && retainedDictation.binding.equals(owner) && retainedDictation.id.equals(id)) retainedDictation = null;
        discardRecordingFiles(owner, id, generation);
    }
    private void discardRecordingFiles(String owner, String id, long generation) {
        dictationWork(() -> {
            dictations.discard(owner, id);
            for (NativeDictationStore.Retirement retirement : dictations.pendingRetirements(owner))
                if (retirement.recordingId.equals(id)) return retirement;
            return null;
        }, (retirement, error) -> {
            if (error != null) { if (generation == connectionGeneration && Objects.equals(owner, binding)) report("dictation_storage_unavailable"); return; }
            if (retirement != null) {
                try { removeLinkedAdmissions(owner, id); }
                catch (Exception failure) { if (generation == connectionGeneration && Objects.equals(owner, binding)) { dictationStorageError = true; report("voice_storage_unavailable"); } return; }
                dictationWork(() -> { dictations.finishDiscard(owner, id); return null; }, (ignored, failure) -> {
                    if (failure != null && generation == connectionGeneration && Objects.equals(owner, binding)) report("dictation_storage_unavailable");
                });
            }
            if (generation == connectionGeneration && Objects.equals(owner, binding)) { publish(); drain(); }
        });
    }
    /** Presence of recordingId is the authenticated discriminator for an adopted admission entry. */
    private static String recordingOwner(JSONObject entry) {
        return entry != null && entry.has("recordingId") ? entry.optString("recordingId") : null;
    }
    private List<String> linkedAdmissions(String owner, String recordingId) throws Exception {
        JSONArray entries = record(owner, () -> store.summaries(owner));
        List<String> result = new ArrayList<>();
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.getJSONObject(i);
            if (recordingId.equals(recordingOwner(entry))) result.add(entry.optString("mutationId"));
        }
        return result;
    }
    private void removeLinkedAdmissions(String owner, String recordingId) throws Exception {
        for (String mutationId : linkedAdmissions(owner, recordingId)) {
            String key = owner + "\n" + mutationId;
            Call call = admissions.remove(key); if (call != null) call.cancel();
            forget(key); cancelledAdmissions.remove(key); removeEntry(owner, mutationId);
        }
    }
    /** Snapshot reads use content-free cached summaries, including when the recording manifest is unreadable. */
    private JSONObject linkedAdmissionSummary(NativeDictationStore.Recording recording) {
        try {
            JSONArray entries = store.summaries(recording.binding);
            for (int i = 0; i < entries.length(); i++) {
                JSONObject entry = entries.getJSONObject(i);
                if (recording.id.equals(recordingOwner(entry))) return entry;
            }
        } catch (Exception ignored) {}
        return null;
    }
    private static JSONObject dictationEntry(NativeDictationStore.Recording record) {
        JSONObject entry = NativeVoiceJson.object("mutationId", record.mutationId, "threadId", record.threadId, "request", record.request,
            "stage", "prepared", "cancelled", false, "createdAt", System.currentTimeMillis());
        if (record.adopted) NativeVoiceJson.put(entry, "recordingId", record.id);
        return entry;
    }
    /** An intact input journal can retain ownership even if the recording directory itself is missing. */
    private NativeDictationStore.Recording orphanedRecording(String owner) throws Exception {
        JSONArray entries = record(owner, () -> store.summaries(owner));
        JSONObject linked = null;
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.getJSONObject(i);
            if (recordingOwner(entry) == null) continue;
            if (linked != null && !recordingOwner(linked).equals(recordingOwner(entry)))
                throw new IllegalStateException("dictation_finalization_conflict");
            linked = entry;
        }
        if (linked == null) return null;
        return new NativeDictationStore.Recording(owner, recordingOwner(linked), linked.optString("threadId"), null,
            "unavailable", "dictation_storage_unavailable", 0, 0, 0, -1, 0, -1,
            true, false, true, "", new JSONObject(), java.util.Collections.emptyList(), linked.optString("mutationId"), null, null, true, false);
    }
    private void restoreDictation(long generation, Runnable done) {
        final String owner = binding;
        dictationLoading = true; publish();
        dictationWork(() -> dictations.pendingRetirements(owner), (retirements, retirementError) -> {
            if (generation != connectionGeneration || !Objects.equals(owner, binding)) return;
            if (retirementError != null) { dictationStorageError = true; dictationLoading = false; report(code(retirementError)); done.run(); return; }
            try {
                for (NativeDictationStore.Retirement retirement : retirements) removeLinkedAdmissions(owner, retirement.recordingId);
            } catch (Exception error) { dictationStorageError = true; dictationLoading = false; report("voice_storage_unavailable"); done.run(); return; }
            dictationWork(() -> {
                for (NativeDictationStore.Retirement retirement : retirements) dictations.finishDiscard(owner, retirement.recordingId);
                return dictations.recover(owner);
            }, (record, error) -> {
                if (generation != connectionGeneration || !Objects.equals(owner, binding)) return;
                dictationLoading = false;
                if (error != null) { dictationStorageError = true; report(code(error)); done.run(); return; }
                dictationStorageError = false; retainedDictation = null;
                if (record == null) {
                    try { acceptDictation(orphanedRecording(owner)); }
                    catch (Exception failure) { dictationStorageError = true; report(code(failure)); }
                    done.run(); return;
                }
                // A reconnect cannot expose or repair native admission for a live Composer-owned reservation.
                if (composerOwnsRecording(record)) { done.run(); return; }
                acceptDictation(record);
                // A frozen request repairs either side of the journal handoff. Bootstrap never sends it.
                if (record != null && record.request != null && !record.stage.equals("rejected")) {
                    try {
                        List<String> links = linkedAdmissions(owner, record.id);
                        if (!links.isEmpty() && (links.size() != 1 || !record.mutationId.equals(links.get(0))))
                            throw new IllegalStateException("dictation_finalization_conflict");
                        JSONObject existing = entry(owner, record.mutationId);
                        if (existing == null) saveEntry(owner, dictationEntry(record));
                        else if (!record.id.equals(recordingOwner(existing)) || !record.mutationId.equals(existing.optString("mutationId")) ||
                            !record.threadId.equals(existing.optString("threadId")) || !NativeDictationStore.sameJson(record.request, existing.optJSONObject("request")))
                            throw new IllegalStateException("dictation_finalization_conflict");
                    } catch (Exception failure) { dictationStorageError = true; report(code(failure)); done.run(); return; }
                    if (!record.handedOff) {
                        dictationLoading = true;
                        dictationWork(() -> dictations.markHandedOff(owner, record.id), (handedOff, failure) -> {
                            if (generation != connectionGeneration || !Objects.equals(owner, binding)) return;
                            dictationLoading = false;
                            if (failure != null) { dictationStorageError = true; report(code(failure)); } else acceptDictation(handedOff);
                            done.run();
                        });
                        return;
                    }
                }
                done.run();
            });
        });
    }
    private NativeDictationStore.Recording requireRecovery(JSONObject args) { return requireRecovery(args, false); }
    private NativeDictationStore.Recording requireRecovery(JSONObject args, boolean discarding) {
        NativeVoiceJson.keys(args, "recordingId", "expectedRecoveryRevision");
        String id = NativeVoiceJson.string(args, "recordingId", 160);
        long revision = NativeVoiceJson.integer(args, "expectedRecoveryRevision", 0, Long.MAX_VALUE);
        NativeDictationStore.Recording record = retainedDictation;
        if (binding == null || record == null || !record.binding.equals(binding) || !record.id.equals(id))
            throw new IllegalStateException("recording_changed");
        if (record.revision != revision) throw new IllegalStateException("recording_revision_conflict");
        if (discarding ? !canDiscardRecording(record) : dictationLoading || dictationOperationPending || active != null && id.equals(active.recordingId))
            throw new IllegalStateException("recording_operation_pending");
        return record;
    }
    private boolean retryConfigurationMatches(NativeDictationStore.Recording record) {
        if (!speechReady()) return false;
        for (String key : new String[] { "speechProvider", "speechEndpoint", "sttModel" })
            if (!Objects.equals(record.config.opt(key), settings.value.opt(key))) return false;
        return true;
    }
    private void retryRecordingRecognition(JSONObject args, Reply reply) {
        NativeDictationStore.Recording record = requireRecovery(args);
        if (dictationStorageError) throw new IllegalStateException("dictation_storage_unavailable");
        if (active != null || record.complete() || record.handedOff || record.overflow() || record.stage.equals("unavailable"))
            throw new IllegalStateException("recording_retry_unavailable");
        if (!canListen()) throw new IllegalStateException("voice_not_ready");
        if (!retryConfigurationMatches(record)) throw new IllegalStateException("speech_configuration_changed");
        JSONObject frozen = NativeVoiceJson.copy(settings.value);
        java.util.Iterator<String> keys = record.config.keys();
        while (keys.hasNext()) { String key = keys.next(); NativeVoiceJson.put(frozen, key, record.config.opt(key)); }
        Active item = new Active(record.threadId, record.threadTitle);
        item.recordingId = record.id; item.recordingBinding = record.binding; item.record = record; item.adopted = true; item.recoveryRecognition = true;
        item.captureEnded = true; item.captureStopping = true; item.finishQueued = true; item.finishIntentSaved = true;
        item.recordingSettings = new NativeVoiceSettings(settings.revision, frozen);
        item.recordingEnvironment = dictationEnvironment.preset();
        item.recordingAudioQuality = uploadPreferences.audioQuality;
        item.mutationId = record.mutationId; item.finishReason = NativeVoiceRecording.FinishReason.TIMEOUT;
        activate(item); phase = "recognizing";
        final long generation = connectionGeneration; final String secret = speechCredential;
        item.preflight = recordingBackend.preflight(item.recordingSettings, secret, (capabilities, error) -> handler.post(() -> {
            if (!ownsRecording(item, record.id) || generation != connectionGeneration) { reply.failed("recording_changed", message("recording_changed")); return; }
            item.preflight = null;
            if (error != null) { interruptRecording(item, error); reply.failed(error, message(error)); return; }
            try { validateAudioQuality(item.recordingAudioQuality, capabilities); }
            catch (IllegalArgumentException unsupported) {
                interruptRecording(item, unsupported.getMessage()); reply.failed(unsupported.getMessage(), message(unsupported.getMessage())); return;
            }
            dictationWork(() -> dictations.journal(record.binding, record.id), (journal, failure) -> {
                if (!ownsRecording(item, record.id)) { reply.failed("recording_changed", message("recording_changed")); return; }
                if (failure != null) { interruptRecording(item, code(failure)); reply.failed(code(failure), message(code(failure))); return; }
                startRecordingCoordinator(item, journal, capabilities, secret, true); publish(); reply.done(snapshot());
            });
        }));
        publish();
    }
    private void sendRecoveredRecording(JSONObject args, Reply reply) throws Exception {
        if (settings.realtime()) throw new IllegalStateException("voice_not_ready");
        NativeDictationStore.Recording record = requireRecovery(args);
        if (dictationStorageError) throw new IllegalStateException("dictation_storage_unavailable");
        if (record.stage.equals("rejected") || record.stage.equals("unavailable") || record.overflow() || !record.complete() || blank(record.text))
            throw new IllegalStateException("recording_send_unavailable");
        if (record.handedOff) {
            String key = record.binding + "\n" + record.mutationId;
            Recovery recovery = recoveries.get(key);
            if (admissions.containsKey(key) || waitingClientAdmissions.contains(key) || recovery != null && recovery.call != null)
                throw new IllegalStateException("recording_operation_pending");
            JSONObject current = entry(binding, record.mutationId);
            if (current == null) throw new IllegalStateException("recording_send_unavailable");
            if (!record.id.equals(recordingOwner(current)) || !record.threadId.equals(current.optString("threadId")) ||
                !NativeDictationStore.sameJson(record.request, current.optJSONObject("request"))) throw new IllegalStateException("dictation_finalization_conflict");
            resumeJournalInput(record.mutationId); publish(); reply.done(snapshot()); return;
        }
        if (active != null) throw new IllegalStateException("voice_busy");
        if (csrf == null || clientConnectionToken == null) throw new IllegalStateException("connection_unavailable");
        Active item = new Active(record.threadId, record.threadTitle);
        item.recordingId = record.id; item.recordingBinding = record.binding; item.record = record; item.adopted = true; item.recoverySend = true;
        item.widgetOrigin = record.widgetOrigin;
        item.captureEnded = true; item.captureStopping = true; item.finishIntentSaved = true; item.recognitionFinalized = true;
        item.recordingSettings = settings; item.frozenOrigin = record.preference == null ? originId : record.preference.optString("originClientId");
        item.frozenSteer = record.preference == null ? settings.flag("followComposerMode") && composerMode.equals("steer") : record.preference.optString("mode").equals("steer");
        item.mutationId = record.mutationId == null ? UUID.randomUUID().toString() : record.mutationId;
        freezeComposerRoute(item);
        activate(item); phase = "submitting";
        final long operation = beginDictationOperation(); publish();
        JSONObject preference = NativeVoiceJson.object("mode", item.frozenSteer ? "steer" : "queue", "originClientId", item.frozenOrigin);
        dictationWork(() -> {
            NativeDictationStore.Recording accepted = record.captureIncomplete ? dictations.acknowledgeIncomplete(record.binding, record.id) : record;
            return accepted.mutationId == null ? dictations.finishIntent(record.binding, record.id, item.mutationId, preference, accepted.widgetOrigin) : accepted;
        }, (updated, error) -> {
            endDictationOperation(operation);
            if (!ownsRecording(item, record.id)) { publish(); reply.failed("recording_changed", message("recording_changed")); return; }
            if (error != null) { interruptRecording(item, code(error)); reply.failed(code(error), message(code(error))); return; }
            item.record = updated; acceptDictation(updated); finalizeRecognition(item, record.text, item.frozenSteer); reply.done(snapshot());
        });
    }
    /** Read only on an explicit user action; transcripts never enter routine bridge snapshots. */
    private void readRecognizedRecordingText(JSONObject args, Reply reply) {
        NativeDictationStore.Recording record = requireRecovery(args);
        if (blank(record.text) || record.threadId == null || blank(record.threadId)) throw new IllegalStateException("recording_text_unavailable");
        final long generation = connectionGeneration;
        dictationWork(() -> dictations.transcript(record.binding, record.id), (text, error) -> {
            if (generation != connectionGeneration || binding == null || !record.binding.equals(binding) ||
                retainedDictation == null || !record.id.equals(retainedDictation.id) || record.revision != retainedDictation.revision) {
                reply.failed("recording_changed", message("recording_changed")); return;
            }
            if (error != null) { reply.failed(code(error), message(code(error))); return; }
            try { requireRecovery(args); }
            catch (Exception changed) { reply.failed(code(changed), message(code(changed))); return; }
            reply.done(NativeVoiceJson.object("recordingId", record.id, "revision", record.revision,
                "threadId", record.threadId, "text", text));
        });
    }
    private void copyRecognizedRecordingText(JSONObject args, Reply reply) {
        NativeDictationStore.Recording record = requireRecovery(args);
        if (blank(record.text)) throw new IllegalStateException("recording_text_unavailable");
        final long generation = connectionGeneration;
        // Read only authenticated text; unreadable pending PCM must not prevent copying its valid prefix.
        dictationWork(() -> dictations.transcript(record.binding, record.id), (text, error) -> {
            if (error != null) { reply.failed(code(error), message(code(error))); return; }
            main.post(() -> {
                JSONObject current = state.optJSONObject("recordingRecovery");
                if (state.optLong("connectionGeneration") != generation || current == null || !record.id.equals(current.optString("recordingId")) ||
                    current.optLong("revision") != record.revision || !current.optBoolean("canCopyRecognizedText")) {
                    reply.failed("recording_changed", message("recording_changed")); return;
                }
                try {
                    ClipboardManager clipboard = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
                    if (clipboard == null) throw new IllegalStateException("copy_failed");
                    clipboard.setPrimaryClip(ClipData.newPlainText("Recognized text", text)); reply.done(snapshot());
                } catch (Exception failure) { reply.failed("copy_failed", message("copy_failed")); }
            });
        });
    }
    private boolean activeRecovery(String recordingId) {
        return active != null && recordingId.equals(active.recordingId) && (active.recoveryRecognition || active.recoverySend);
    }
    private boolean canDiscardRecording(NativeDictationStore.Recording record) {
        return !dictationLoading && !discardedDictations.contains(record.binding + "\n" + record.id) &&
            (activeRecovery(record.id) || !dictationOperationPending && (active == null || !record.id.equals(active.recordingId)));
    }
    /** Fence a matching recovery before any asynchronous tombstone write; storage deletion belongs to that write. */
    private void cancelRecoveryForDiscard(String recordingId) {
        if (!activeRecovery(recordingId)) return;
        Active item = active;
        item.stopped = true; item.completedMaySubmit = false; active = null;
        if (captureOwner == item) captureOwner = null;
        if (item.preflight != null) item.preflight.cancel();
        if (item.speechRequest != null) item.speechRequest.cancel();
        if (item.recording != null) item.recording.cancelForDiscard();
        closeRecordingTransport(item); audio.stop();
        item.recording = null; item.captureId = null;
    }
    private void discardRecording(JSONObject args, Reply reply) throws Exception {
        NativeDictationStore.Recording record = requireRecovery(args, true);
        final long generation = connectionGeneration;
        final List<String> linked = linkedAdmissions(record.binding, record.id);
        final String mutation = record.mutationId != null ? record.mutationId : activeRecovery(record.id) && active.mutationId != null ?
            active.mutationId : linked.isEmpty() ? null : linked.get(0);
        final long operation = beginDictationOperation(); discardedDictations.add(record.binding + "\n" + record.id);
        cancelRecoveryForDiscard(record.id);
        for (String id : linked) {
            String key = record.binding + "\n" + id;
            Call call = admissions.remove(key); if (call != null) call.cancel();
            preparingAdmissions.remove(key); forget(key); cancelledAdmissions.add(key);
        }
        publish();
        // The durable terminal identifies the recording independently of a damaged manifest. Bootstrap also removes
        // every journal entry with this recordingId before deleting the marker, even across a crash in this callback.
        dictationWork(() -> { dictations.beginDiscard(record.binding, record.id, mutation); return null; }, (ignored, error) -> {
            if (generation != connectionGeneration || !Objects.equals(binding, record.binding)) { reply.failed("recording_changed", message("recording_changed")); return; }
            if (error != null) {
                discardedDictations.remove(record.binding + "\n" + record.id);
                // Re-read durable state: a failed write may have left either the original draft or a terminal marker.
                // Bootstrap repairs the latter without ever recognizing audio or posting the cancelled Send.
                restoreDictation(generation, () -> {
                    endDictationOperation(operation); report(code(error)); publish(); reply.failed(code(error), message(code(error)));
                });
                return;
            }
            endDictationOperation(operation);
            try { removeLinkedAdmissions(record.binding, record.id); }
            catch (Exception failure) { dictationStorageError = true; report("voice_storage_unavailable"); reply.failed("voice_storage_unavailable", message("voice_storage_unavailable")); return; }
            retainedDictation = null;
            dictationWork(() -> { dictations.finishDiscard(record.binding, record.id); return null; }, (unused, failure) -> {
                if (failure != null && Objects.equals(binding, record.binding)) report(code(failure));
            });
            publish(); reply.done(snapshot()); drain();
        });
    }

    /** Runs a record operation; an unreadable record is quarantined, reported once, and the operation retried from defaults. */
    private <T> T record(String ownerBinding, StoreAction<T> action) throws Exception {
        try { return action.run(); }
        catch (NativeVoiceStore.CorruptRecord error) {
            store.quarantine(ownerBinding, error.record);
            if (ownerBinding.equals(binding)) report(error.record.equals(NativeVoiceStore.PREFERENCES_RECORD) ? "voice_settings_reset" :
                error.record.equals(NativeVoiceStore.ENVIRONMENT_PREFERENCES_RECORD) ? "voice_dictation_environment_reset" :
                error.record.equals(NativeVoiceStore.UPLOAD_PREFERENCES_RECORD) ? "voice_audio_quality_reset" : "voice_" + error.record + "_reset");
            return action.run();
        }
    }
    private JSONObject entry(String ownerBinding, String id) throws Exception { return record(ownerBinding, () -> store.entry(ownerBinding, id)); }
    private void saveEntry(String ownerBinding, JSONObject entry) throws Exception { record(ownerBinding, () -> { store.saveEntry(ownerBinding, entry); return null; }); }
    private void removeEntry(String ownerBinding, String id) throws Exception { record(ownerBinding, () -> { store.removeEntry(ownerBinding, id); return null; }); }
    private boolean activeAdmission(String id) { return active != null && active.admission != null && id.equals(active.admission.optString("mutationId")); }
    private boolean discardedAdmission(String owner, JSONObject entry) {
        String recordingId = recordingOwner(entry);
        return recordingId != null && discardedDictations.contains(owner + "\n" + recordingId);
    }
    private void submit(String ownerBinding, String ownerOrigin, String ownerCredential, JSONObject entry, boolean refreshed) {
        String id = entry.optString("mutationId"), key = ownerBinding + "\n" + id;
        final long generation = connectionGeneration;
        try {
            JSONObject current = entry(ownerBinding, id);
            if (current == null || discardedAdmission(ownerBinding, current) || current.optBoolean("cancelled") || cancelledAdmissions.contains(key) || admissions.containsKey(key)) return;
            if (ownerBinding.equals(binding) && clientConnectionToken == null) {
                if (activeAdmission(id)) active.endContinuousSession();
                waitingClientAdmissions.add(key); publish(); return;
            }
            waitingClientAdmissions.remove(key);
            NativeVoiceJson.put(current, "stage", "possiblySubmitted"); saveEntry(ownerBinding, current);
            Call call = http.request(ownerOrigin, ownerCredential, csrf, "POST", "/api/threads/" + Uri.encode(current.optString("threadId")) + "/inputs",
                externalInputRequest(current.optJSONObject("request")), (status, value, failure) -> handler.post(() -> {
                    admissions.remove(key);
                    // After a reconnect to the same binding, an unknown outcome still needs read-only reconciliation.
                    if (authenticationLost(status, generation)) { if (ownerBinding.equals(binding)) reconcile(id, false, null); return; }
                    try { admissionResult(ownerBinding, ownerOrigin, ownerCredential, id, generation, refreshed, status, value); }
                    catch (Exception error) { report("voice_storage_unavailable"); }
                }));
            admissions.put(key, call); publish();
        } catch (Exception error) { report("voice_storage_unavailable"); }
    }
    private void admissionResult(String ownerBinding, String ownerOrigin, String ownerCredential, String id, long generation, boolean refreshed,
        int status, JSONObject value) throws Exception {
        String key = ownerBinding + "\n" + id;
        JSONObject remaining = entry(ownerBinding, id); if (remaining == null || discardedAdmission(ownerBinding, remaining)) return;
        if (status >= 200 && status < 300 && receiptMatches(value, remaining)) { accepted(ownerBinding, id, value, generation); return; }
        JSONObject error = value == null ? null : value.optJSONObject("error");
        boolean csrfRejected = status == 403 && error != null && error.optString("code").equals("csrf_token_invalid");
        boolean cancelled = remaining.optBoolean("cancelled") || cancelledAdmissions.contains(key);
        boolean current = generation == connectionGeneration && ownerBinding.equals(binding);
        boolean registrationRejected = status == 409 && error != null && error.optString("code").equals("client_registration_required");
        if (registrationRejected && cancelled) { rejected(ownerBinding, id, null, false); return; }
        if (registrationRejected && current) {
            // This response is produced before the server admits any input. Retry the same journaled request only after registration.
            NativeVoiceJson.put(remaining, "stage", "prepared"); saveEntry(ownerBinding, remaining);
            waitingClientAdmissions.add(key); clientControls.reconnect(false); publish(); return;
        }
        // A CSRF rejection admitted nothing; with cancellation intent there is nothing left to deliver.
        if (csrfRejected && cancelled) { rejected(ownerBinding, id, null, false); return; }
        if (csrfRejected && !refreshed && current) {
            // The refresh holds the admission slot, so Stop records intent without a competing receipt read.
            Call refresh = loadSession(connectionGeneration,
                () -> { admissions.remove(key); retryAfterCsrfRefresh(ownerBinding, ownerOrigin, ownerCredential, id); },
                code -> { admissions.remove(key); csrfRefreshFailed(ownerBinding, id); });
            admissions.put(key, refresh); publish();
            return;
        }
        String diagnostic = diagnostic(error);
        if (definitiveRejection(status, error == null ? "" : error.optString("code"))) { rejected(ownerBinding, id, diagnostic, true); return; }
        // Otherwise the outcome is unknown. The current binding reconciles read-only, even after a reconnect that this
        // in-flight attempt outlived; another binding's entry waits until that binding reconnects. Neither resends.
        if (!ownerBinding.equals(binding)) return;
        if (activeAdmission(id)) phase = "recovering";
        reconcile(id, false, diagnostic);
    }
    private void retryAfterCsrfRefresh(String ownerBinding, String ownerOrigin, String ownerCredential, String id) {
        try {
            JSONObject latest = entry(ownerBinding, id); if (latest == null) return;
            if (latest.optBoolean("cancelled") || cancelledAdmissions.contains(ownerBinding + "\n" + id)) { rejected(ownerBinding, id, null, false); return; }
            submit(ownerBinding, ownerOrigin, ownerCredential, latest, true);
        } catch (Exception error) { report("voice_storage_unavailable"); }
    }
    private void csrfRefreshFailed(String ownerBinding, String id) {
        try {
            JSONObject latest = entry(ownerBinding, id); if (latest == null) return;
            if (latest.optBoolean("cancelled") || cancelledAdmissions.contains(ownerBinding + "\n" + id)) { rejected(ownerBinding, id, null, false); return; }
            if (!ownerBinding.equals(binding)) return;
            if (activeAdmission(id)) phase = "recovering";
            reconcile(id, false, null);
        } catch (Exception error) { report("voice_storage_unavailable"); }
    }
    /**
     * A completed 4xx admitted nothing, except authentication, CSRF, timeout and rate-limit responses. A pending
     * uncertain thread operation is resolvable by the user, so that input stays in recovery for an explicit Resume.
     */
    static boolean definitiveRejection(int status, String code) {
        return status >= 400 && status < 500 && status != 401 && status != 408 && status != 429 &&
            !(status == 403 && code.equals("csrf_token_invalid")) && !code.equals("operation_outcome_uncertain");
    }
    private static String diagnostic(JSONObject error) {
        Object message = error == null ? null : error.opt("message");
        if (!(message instanceof String) || blank((String) message)) return null;
        String text = (String) message; int end = Math.min(500, text.length());
        if (end < text.length() && Character.isHighSurrogate(text.charAt(end - 1))) end--;
        return text.substring(0, end);
    }
    private boolean receiptMatches(JSONObject receipt, JSONObject entry) {
        if (receipt == null) return false;
        try { NativeVoiceProtocol.receipt(receipt); }
        catch (IllegalArgumentException error) { return false; }
        return entry.optString("mutationId").equals(receipt.optString("mutationId")) && entry.optString("threadId").equals(receipt.optString("threadId"));
    }
    private void forget(String key) { waitingClientAdmissions.remove(key); Recovery recovery = recoveries.remove(key); if (recovery != null && recovery.call != null) recovery.call.cancel(); }
    private void accepted(String ownerBinding, String id, JSONObject receipt, long generation) throws Exception {
        // A found receipt, including queued or submitting, is the definitive admission. Dispatch then belongs to the thread.
        JSONObject acceptedEntry = entry(ownerBinding, id); if (acceptedEntry == null) return;
        String recordingId = recordingOwner(acceptedEntry), key = ownerBinding + "\n" + id;
        inputSubmitted(ownerBinding, id, receipt, acceptedEntry, generation); forget(key);
        if (recordingId != null) {
            // The journal authenticates ownership independently of the recording manifest, including damaged or missing PCM.
            dictationWork(() -> { dictations.beginDiscard(ownerBinding, recordingId, id); return null; }, (ignored, error) -> {
                if (error != null) { if (ownerBinding.equals(binding)) report(code(error)); return; }
                try { removeLinkedAdmissions(ownerBinding, recordingId); }
                catch (Exception failure) { if (ownerBinding.equals(binding)) report("voice_storage_unavailable"); return; }
                discardedDictations.add(ownerBinding + "\n" + recordingId);
                if (retainedDictation != null && ownerBinding.equals(retainedDictation.binding) && recordingId.equals(retainedDictation.id)) retainedDictation = null;
                dictationWork(() -> { dictations.finishDiscard(ownerBinding, recordingId); return null; }, (unused, failure) -> {
                    if (failure != null && ownerBinding.equals(binding)) report(code(failure));
                });
                finishAccepted(ownerBinding, id, receipt);
            });
        } else {
            removeEntry(ownerBinding, id); cancelledAdmissions.remove(key);
            String ordinaryId = activeAdmission(id) ? active.recordingId : null;
            if (ordinaryId != null) discardStoredRecording(ownerBinding, ordinaryId);
            finishAccepted(ownerBinding, id, receipt);
        }
    }
    private void finishAccepted(String ownerBinding, String id, JSONObject receipt) {
        if (!ownerBinding.equals(binding)) return;
        String status = receipt.optString("status");
        if (activeAdmission(id)) finishItem(active, status.equals("queued") || status.equals("submitting") || status.equals("accepted")
            ? receipt.optString("admittedMode") : null);
        else { publish(); drain(); }
        if (status.equals("failed") || status.equals("recovery_required") || status.equals("cancelled"))
            report("input_" + status, receipt.has("diagnostic") ? receipt.optString("diagnostic") : null);
    }
    /** Collapse only the same expansion that saw this recording finish. */
    private void overlaySubmitted(Active item, long generation) {
        Feedback recipient = item.overlayAtFinish;
        String session = item.overlaySession;
        if (recipient == null || session == null || !sessionStarted || !session.equals(attachedSessionId)) return;
        item.overlayAtFinish = null;
        main.post(() -> {
            NativeVoiceWidgetState.Scope scope = widget.scope();
            if (scope.connection() != generation || !session.equals(scope.session()) ||
                    !NativeVoiceControls.unlocked(context)) return;
            recipient.sent();
        });
    }
    /** A current local Send may move its visible transcript; journal recovery and other devices never do. */
    private void inputSubmitted(String ownerBinding, String id, JSONObject receipt, JSONObject acceptedEntry, long generation) {
        final Object submittedContext = inputSubmissionContext;
        final String threadId = receipt.optString("threadId"), status = receipt.optString("status");
        if (generation != connectionGeneration || !ownerBinding.equals(binding) || !activeAdmission(id) ||
            active.stopped || active.submissionNotified || active.admission.optBoolean("cancelled") ||
            cancelledAdmissions.contains(ownerBinding + "\n" + id) ||
            !(status.equals("queued") || status.equals("submitting") || status.equals("accepted"))) return;
        overlaySubmitted(active, generation);
        if (!nativeVisible || !foregroundVisible || !threadId.equals(foregroundThread) ||
                !receipt.optString("admittedMode").equals("submit")) return;
        // Use the exact authenticated request before admission cleanup removes it; snapshots never carry this text.
        JSONObject request = acceptedEntry.optJSONObject("request");
        Object value = request == null ? null : request.opt("text");
        if (!(value instanceof String) || blank((String) value) || NativeVoiceJson.bytes((String) value) > NativeDictationStore.MAX_TEXT_BYTES) return;
        active.submissionNotified = true;
        final JSONObject event = NativeVoiceJson.object("profileId", profileId, "serverOrigin", origin, "identity", identity,
            "connectionGeneration", generation, "threadId", threadId, "operationId", receipt.optString("operationId"),
            "queuedInputId", receipt.has("queuedInputId") ? receipt.optString("queuedInputId") : null, "text", value);
        // Capture recipients now: a WebView opened after admission must not receive this transient event.
        final List<Observer> recipients = new ArrayList<>(observers);
        main.post(() -> {
            JSONObject current = state, foreground = current.optJSONObject("foreground");
            if (submittedContext != inputSubmissionContext || !nativeVisible ||
                current.optLong("connectionGeneration", -1) != generation ||
                !event.optString("profileId").equals(current.optString("profileId")) ||
                !event.optString("serverOrigin").equals(current.optString("serverOrigin")) ||
                !event.optString("identity").equals(current.optString("identity")) || foreground == null ||
                !foreground.optBoolean("visible") || !threadId.equals(foreground.optString("threadId"))) return;
            for (Observer observer : recipients) if (observers.contains(observer)) observer.event("inputSubmitted", event);
        });
    }
    private void rejected(String ownerBinding, String id, String diagnostic, boolean notify) throws Exception {
        String key = ownerBinding + "\n" + id;
        forget(key); cancelledAdmissions.remove(key);
        final String recordingId = recordingOwner(entry(ownerBinding, id));
        final String ordinaryId = activeAdmission(id) && recordingId == null ? active.recordingId : null;
        // Persist the definitive rejection before removing the input journal. A crash must never turn it into Resume.
        dictationWork(() -> {
            return recordingId == null ? null : dictations.reject(ownerBinding, recordingId, "input_rejected");
        }, (record, error) -> {
            if (error != null) { if (ownerBinding.equals(binding)) report(code(error)); return; }
            try { removeEntry(ownerBinding, id); } catch (Exception failure) { report("voice_storage_unavailable"); return; }
            acceptDictation(record);
            if (ordinaryId != null) discardStoredRecording(ownerBinding, ordinaryId);
            if (!ownerBinding.equals(binding)) return;
            if (activeAdmission(id)) finishItem(active); else publish();
            if (notify) report("input_rejected", diagnostic == null ? null : "Sedes rejected the input: " + diagnostic);
        });
    }
    private void uncertain(String ownerBinding, String id, String diagnostic, Recovery recovery) {
        // The first reconciliation releases the single active slot; the entry stays visible and reconciles read-only.
        if (activeAdmission(id)) finishItem(active); else publish();
        if (!recovery.reported) {
            recovery.reported = true;
            report("input_outcome_uncertain", diagnostic == null ? null : "Input delivery is uncertain. Server response: " + diagnostic);
        }
        if (recovery.attempts >= RECONCILE_ATTEMPTS) return;
        final String key = ownerBinding + "\n" + id; final long token = recovery.token;
        handler.postDelayed(() -> {
            if (recoveries.get(key) != recovery || recovery.token != token || recovery.call != null || admissions.containsKey(key)) return;
            reconcile(id, false, null);
        }, backoff(++recovery.attempts));
    }
    private void cancelEntry(String ownerBinding, String id, boolean reconcile) {
        if (ownerBinding == null) return;
        String key = ownerBinding + "\n" + id;
        cancelledAdmissions.add(key);
        try {
            JSONObject current = entry(ownerBinding, id); if (current == null) return;
            if (current.optString("stage").equals("prepared") && recordingOwner(current) == null) { removeEntry(ownerBinding, id); forget(key); }
            else {
                if (!current.optBoolean("cancelled")) { NativeVoiceJson.put(current, "cancelled", true); saveEntry(ownerBinding, current); }
                // An in-flight attempt reports its own outcome; reading the receipt concurrently would only race it.
                if (reconcile && ownerBinding.equals(binding) && !admissions.containsKey(key)) reconcile(id, false, null);
            }
        } catch (Exception error) { report("voice_storage_unavailable"); }
    }
    private void cancelOutstanding(boolean reconcile) {
        if (binding == null) return;
        try { JSONArray entries = record(binding, () -> store.summaries(binding)); for (int i = 0; i < entries.length(); i++) cancelEntry(binding, entries.getJSONObject(i).optString("mutationId"), reconcile); }
        catch (Exception error) { report("voice_storage_unavailable"); }
    }
    /** Reads every journaled receipt again with a fresh retry budget; never sends input. */
    private void recoverOutstanding() {
        if (binding == null || dictationLoading) return;
        try {
            JSONArray entries = record(binding, () -> store.summaries(binding));
            for (int i = 0; i < entries.length(); i++) {
                JSONObject summary = entries.getJSONObject(i);
                String id = summary.optString("mutationId"), key = binding + "\n" + id;
                String recordingId = recordingOwner(summary);
                if (discardedAdmission(binding, summary)) continue;
                if (recordingId != null && (dictationStorageError || retainedDictation == null || !recordingId.equals(retainedDictation.id) || retainedDictation.stage.equals("unavailable"))) continue;
                if (preparingAdmissions.contains(key) || admissions.containsKey(key) || waitingClientAdmissions.contains(key)) continue;
                Recovery recovery = recoveries.get(key);
                if (recovery != null) { recovery.attempts = 0; if (recovery.call != null) continue; }
                reconcile(id, false, null);
            }
        } catch (Exception error) { report("voice_storage_unavailable"); }
    }
    private void resumeClientAdmissions() {
        // These are existing Sends waiting for a registration, never a new recording or a new mutation.
        if (binding == null || clientConnectionToken == null) return;
        for (String key : new ArrayList<>(waitingClientAdmissions)) {
            if (!key.startsWith(binding + "\n")) continue;
            String id = key.substring(binding.length() + 1);
            try {
                JSONObject current = entry(binding, id);
                if (current == null || current.optBoolean("cancelled")) { waitingClientAdmissions.remove(key); continue; }
                submit(binding, origin, credential, current, false);
            } catch (Exception error) { report("voice_storage_unavailable"); }
        }
    }
    private void reconcile(String id, boolean allowSubmit, String diagnostic) {
        // A receipt recovered later must never turn the microphone back on.
        if (activeAdmission(id)) active.endContinuousSession();
        final String ownerBinding = binding, ownerOrigin = origin, ownerCredential = credential;
        if (ownerBinding == null) return;
        final String key = ownerBinding + "\n" + id;
        if (preparingAdmissions.contains(key)) return;
        Recovery existing = recoveries.get(key);
        if (existing == null) recoveries.put(key, existing = new Recovery());
        if (existing.call != null) { if (!allowSubmit) return; existing.call.cancel(); }
        final Recovery recovery = existing; final long token = ++recovery.token, generation = connectionGeneration;
        recovery.call = http.request(ownerOrigin, ownerCredential, null, "GET", "/api/input-receipts/" + Uri.encode(id), null,
            (status, value, failure) -> handler.post(() -> {
                if (recoveries.get(key) != recovery || recovery.token != token) return;
                recovery.call = null;
                if (authenticationLost(status, generation)) return;
                try {
                    JSONObject current = entry(ownerBinding, id); if (current == null || discardedAdmission(ownerBinding, current)) { recoveries.remove(key); publish(); return; }
                    String lookup = null;
                    if (status == 200 && value != null) {
                        try { lookup = NativeVoiceProtocol.receiptLookup(value); }
                        catch (IllegalArgumentException error) { lookup = null; }
                    }
                    if ("found".equals(lookup) && receiptMatches(value.optJSONObject("receipt"), current)) { accepted(ownerBinding, id, value.optJSONObject("receipt"), generation); return; }
                    if (allowSubmit && "notObserved".equals(lookup) && !current.optBoolean("cancelled"))
                        submit(ownerBinding, ownerOrigin, ownerCredential, current, false);
                    else uncertain(ownerBinding, id, diagnostic, recovery);
                } catch (Exception error) { report("voice_storage_unavailable"); }
            }));
        publish();
    }
    private void resumeInput(String id) throws Exception {
        if (dictationLoading) throw new IllegalStateException("recording_operation_pending");
        if (binding != null && recordingOwner(entry(binding, id)) != null) throw new IllegalStateException("recording_recovery_required");
        resumeJournalInput(id);
    }
    private void resumeJournalInput(String id) throws Exception {
        if (settings.realtime()) throw new IllegalStateException("voice_not_ready");
        if (binding == null) throw new IllegalStateException("authentication_required");
        String key = binding + "\n" + id;
        JSONObject current = entry(binding, id);
        if (current == null) throw new IllegalStateException("input_recovery_not_found");
        if (current.optBoolean("cancelled")) { NativeVoiceJson.put(current, "cancelled", false); saveEntry(binding, current); }
        cancelledAdmissions.remove(key);
        // An attempt already in flight reports its own outcome.
        if (admissions.containsKey(key)) return;
        Recovery recovery = recoveries.get(key);
        if (recovery != null) { recovery.attempts = 0; recovery.reported = false; }
        reconcile(id, true, null);
    }
    /** Explicitly resolves a recovery entry: cancels any in-flight request and removes the journaled input. */
    private void discardInput(String id) throws Exception {
        if (dictationLoading) throw new IllegalStateException("recording_operation_pending");
        if (binding != null && recordingOwner(entry(binding, id)) != null) throw new IllegalStateException("recording_recovery_required");
        if (binding == null) throw new IllegalStateException("authentication_required");
        String key = binding + "\n" + id;
        if (entry(binding, id) == null) throw new IllegalStateException("input_recovery_not_found");
        Call attempt = admissions.remove(key); if (attempt != null) attempt.cancel();
        forget(key); cancelledAdmissions.remove(key);
        removeEntry(binding, id);
        if (activeAdmission(id)) finishItem(active);
    }
    // The launcher and the dialog consume a projection of this same owner. Neither is a
    // WebView observer (which would monitor devices and consume pending navigation).
    private void publishWidget(JSONObject state) {
        Frame previous = widget;
        Frame next = Frame.from(previous, state, sessionStarted ? attachedSessionId : null, lastViewedThread,
            active != null && active.recordingMutationPending);
        if (next.equals(previous)) return;
        widget = next;
        main.post(() -> {
            if (widget != next) return;
            if (current() == this) NativeVoiceWidgetProvider.refresh(context);
            for (Runnable observer : widgetObservers) observer.run();
        });
    }
    void observeWidget(Runnable observer) { widgetObservers.add(observer); }
    void unobserveWidget(Runnable observer) { widgetObservers.remove(observer); }
    void observeWidgetLookup(Runnable observer) { lookupObservers.add(observer); }
    void unobserveWidgetLookup(Runnable observer) { lookupObservers.remove(observer); }
    Frame widgetFrame() {
        Frame frame = widget;
        return frame.token().equals(widgetLookup) ? frame.checking() : frame;
    }
    NativeVoiceWidgetDestinations.Context widgetPicker(String token) {
        // Presentation can be busy while this picker still owns its rows and in-flight reads.
        Frame frame = widget;
        if (!frame.ownsPicker(token)) return null;
        return new NativeVoiceWidgetDestinations.Context(frame.scope().target(), frame.scope().defaultId(), frame.lastViewedId());
    }
    private boolean widgetCurrent(String token, Action action) {
        return widgetFrame().accepts(token, action) && widgetOwnerCurrent();
    }
    private boolean widgetOwnerCurrent() {
        if (!sessionStarted || binding == null || !settings.active()) return false;
        NativeVoiceWidgetState.Scope owner = widget.scope();
        return connectionGeneration == owner.connection() && Objects.equals(attachedSessionId, owner.session()) &&
            idleTargetRevision == owner.targetRevision() && Objects.equals(active == null ? null : active.id, owner.interaction()) &&
            Objects.equals(active == null ? null : active.recordingId, owner.recording());
    }
    /** Keep credentials on the voice owner. Never deliver one connection's rows to another dialog. */
    void widgetRequest(String token, String path, JSONObject body, NativeVoiceHttp.Result callback) {
        handler.post(() -> {
            if (!widget.ownsPicker(token) || !widgetOwnerCurrent() || clientConnectionToken == null || !NativeVoiceControls.unlocked(context)) {
                main.post(() -> callback.done(0, null, "widget_changed")); return;
            }
            long generation = connectionGeneration;
            http.request(origin, credential, body == null ? null : csrf, body == null ? "GET" : "POST", path, body,
                (status, value, failure) -> handler.post(() -> {
                    authenticationLost(status, generation);
                    main.post(() -> {
                        if (widgetPicker(token) == null || !NativeVoiceControls.unlocked(context)) callback.done(0, null, "widget_changed");
                        else callback.done(status, value, failure);
                    });
                }));
        });
    }
    void widgetSelect(String token, String id, Consumer<String> result) {
        handler.post(() -> checkWidgetTarget(token, id, Action.PICK, error -> main.post(() -> result.accept(error))));
    }
    private static final String WIDGET_CHANGED = "Voice changed. Check the destination and try again.";
    private boolean targetCurrent(String token, String id, Action action) {
        if (action != Action.TARGET) return widgetCurrent(token, action);
        Frame current = widgetFrame();
        return current.token().equals(token) && widgetOwnerCurrent() && id.equals(visibleThread()) &&
            NativeVoiceOverlayState.from(current, state).targetAction() == Action.TARGET;
    }
    private void checkWidgetTarget(String token, String id, Action action, Consumer<String> result) {
        if (token.equals(widgetLookup) || id == null || !targetCurrent(token, id, action) ||
                clientConnectionToken == null || !NativeVoiceControls.unlocked(context)) {
            result.accept(WIDGET_CHANGED); return;
        }
        Object navigation = inputSubmissionContext;
        long generation = connectionGeneration, revision = settings.revision;
        widgetLookup = token;
        refreshWidget();
        Call lookup = http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(id) + "/summary", null,
            (status, value, failure) -> handler.post(() -> {
                if (token.equals(widgetLookup)) widgetLookup = null;
                refreshWidget();
                if (authenticationLost(status, generation) || !targetCurrent(token, id, action) || revision != settings.revision ||
                    action == Action.TARGET && navigation != inputSubmissionContext ||
                    !NativeVoiceControls.unlocked(context) ||
                    clientConnectionToken == null || action == Action.HOME && !id.equals(settings.text("voiceThreadId"))) {
                    result.accept(WIDGET_CHANGED); return;
                }
                NativeVoiceWidgetDestinations.Row row = status == 200 ? NativeVoiceWidgetDestinations.summary(value, id) : null;
                if (row == null) { result.accept("Could not confirm the voice thread. Destination unchanged."); return; }
                try {
                    JSONObject args = NativeVoiceJson.object("threadId", id, "threadTitle", row.title());
                    if (active == null && phase.equals("idle")) {
                        setNextRecordingTarget(args); publish(); result.accept(null);
                    } else if (action == Action.TARGET && playingSpeech()) {
                        retargetInterruption(NativeVoiceJson.object("interactionId", active.id, "threadId", id));
                        publish(); result.accept(null);
                    } else if (active != null && active.recording != null) {
                        // A silence endpoint can arrive from the capture thread. Reserve the edit before
                        // it can invalidate the recording and before retarget clears staged client actions.
                        synchronized (active.captureLock) {
                            if (!canRetargetRecording()) { result.accept(WIDGET_CHANGED); return; }
                            NativeVoiceJson.put(args, "recordingId", active.recordingId);
                            retarget(args, widgetReply(result));
                        }
                    } else result.accept(WIDGET_CHANGED);
                } catch (IllegalArgumentException | IllegalStateException error) { result.accept(message(code(error))); }
            }));
        handler.postDelayed(() -> { if (token.equals(widgetLookup)) lookup.cancel(); }, 5000);
    }
    private void refreshWidget() {
        main.post(() -> {
            if (current() == this) NativeVoiceWidgetProvider.refresh(context);
            for (Runnable observer : lookupObservers) observer.run();
        });
    }
    private Reply widgetReply(Consumer<String> result) {
        return new Reply() {
            public void done(JSONObject value) { result.accept(null); }
            public void failed(String code, String message) { result.accept(message); }
        };
    }
    /** One accepted control owns its feedback, even across deferred microphone startup. */
    private final class WidgetCommand {
        final Feedback bar;
        final long generation = connectionGeneration;
        final String session = sessionStarted ? attachedSessionId : null;
        String interaction = active == null ? null : active.id;
        boolean reported;

        WidgetCommand(Feedback bar) { this.bar = bar; }

        void feedback(String error) {
            if (error == null || reported) return;
            reported = true;
            String owner = interaction;
            main.post(() -> {
                NativeVoiceWidgetState.Scope scope = widget.scope();
                if (scope.connection() != generation || !Objects.equals(scope.session(), session) ||
                        !NativeVoiceControls.unlocked(context)) return;
                if (bar != null) {
                    if (scope.interaction() != null && !scope.interaction().equals(owner)) return;
                    if (bar.deliver(error)) return;
                }
                if (current() == NativeVoiceRuntime.this)
                    android.widget.Toast.makeText(context, error, android.widget.Toast.LENGTH_SHORT).show();
            });
        }
    }
    /** A menu choice belongs to the displayed connection, settings and interaction. */
    void overlayMode(Frame frame, JSONObject shown, String mode, Feedback bar) {
        handler.post(() -> {
            if (!floatingControlVisible() || binding == null || !frame.token().equals(widget.token()) ||
                    shown.optLong("connectionGeneration") != connectionGeneration ||
                    shown.optLong("settingsRevision") != settings.revision ||
                    shown.optJSONObject("realtime").optLong("generation") != state.optJSONObject("realtime").optLong("generation")) {
                updateFloating(); return;
            }
            WidgetCommand command = new WidgetCommand(bar);
            chooseMode(mode, action -> requestFloatingWindow(action, shown.optJSONObject("realtime").optLong("generation"), command),
                command::feedback);
        });
    }

    // A launcher menu owns its foreground handoff. It neither depends on nor enables the overlay.
    // After a system permission prompt, re-enter through the same guards with the original menu key.
    void widgetMode(String key, String mode, BooleanSupplier visible, Runnable permissions, Consumer<String> result) {
        handler.post(() -> {
            Frame frame = widget;
            if (!frame.ownsMenu(key) || binding == null || frame.scope().connection() != connectionGeneration ||
                    frame.menu().revision() != settings.revision || !frame.menu().mode().equals(settings.mode()) ||
                    frame.menu().call() != state.optJSONObject("realtime").optLong("generation") ||
                    !visible.getAsBoolean() || !NativeVoiceControls.unlocked(context)) {
                result.accept(WIDGET_CHANGED); return;
            }
            chooseMode(mode, action -> {
                if (permissions != null) { main.post(permissions); return; }
                beginSpeechStart(new ControlStart(action.speechMode(), connectionGeneration, settings.revision,
                    frame.menu().call(), visible, widgetReply(result)));
            }, result);
        });
    }

    private void chooseMode(String mode, Consumer<Action> start, Consumer<String> result) {
        cancelSpeechSwitch();
        if (settings.mode().equals(mode)) { publish(); result.accept(null); return; }
        if (!realtime.running() && sessionStartId != null) { result.accept(WIDGET_CHANGED); return; }
        if (!sessionStarted && ("input".equals(mode) || "speak".equals(mode))) {
            if (!speechReady()) { result.accept(message("speech_configuration_required")); return; }
            if (csrf == null || originId == null) { result.accept("Connect to Sedes before starting voice."); return; }
            start.accept(mode.equals("input") ? Action.MODE_INPUT : Action.MODE_SPEAK);
            return;
        }
        try { applyControlMode(mode); }
        catch (Exception error) { publish(); result.accept(message(code(error))); return; }
        result.accept(null);
    }
    private void applyControlMode(String mode) throws Exception {
        // Any required service launch is already owned by the visible handoff window.
        updateSettings(NativeVoiceJson.object("expectedRevision", settings.revision,
            "patch", NativeVoiceJson.object("audioMode", mode)), false);
    }

    /** Actions unique to the floating window require the displayed Chat or call as well as the speech token. */
    void overlayAction(Frame frame, JSONObject shown, Action action, Feedback bar) {
        if (!NativeVoiceOverlayState.from(frame, shown).allows(action)) { updateFloating(); return; }
        if (frame.accepts(frame.token(), action)) {
            widgetAction(frame.token(), action, bar);
            return;
        }
        handler.post(() -> {
            Frame current = widgetFrame();
            if (!NativeVoiceControls.unlocked(context) || !frame.token().equals(current.token()) ||
                    shown.optLong("connectionGeneration") != connectionGeneration ||
                    !NativeVoiceOverlayState.from(current, state).allows(action)) {
                updateFloating(); return;
            }
            WidgetCommand command = new WidgetCommand(bar);
            try {
                if (settings.realtime()) {
                    long call = shown.optJSONObject("realtime").optLong("generation");
                    if (!floatingVisible() || state.optJSONObject("realtime").optLong("generation") != call) return;
                    switch (action) {
                        case CALL_GPT, CALL_THREAD, CAMERA -> {
                            if (settings.revision != shown.optLong("settingsRevision")) return;
                            requestFloatingWindow(action, call, command);
                            return;
                        }
                        case MUTE, UNMUTE, STOP_CAMERA, HANG_UP -> controlCall(action, call);
                        default -> { return; }
                    }
                } else {
                    if (!widgetOwnerCurrent()) return;
                    String thread = shown.optJSONObject("foreground").optString("threadId", null);
                    switch (action) {
                        case TARGET -> {
                            checkWidgetTarget(frame.token(), thread, action, command::feedback);
                            return;
                        }
                        case RELEASE_TARGET -> {
                            if (thread == null || !thread.equals(visibleThread()) ||
                                    !releaseRetainedVoiceTarget(NativeVoiceOverlayState.retainedRevision(shown))) return;
                        }
                        case END -> stopInteraction();
                        default -> { return; }
                    }
                }
                publish();
            } catch (IllegalArgumentException | IllegalStateException error) { command.feedback(message(code(error))); }
        });
    }

    private void controlCall(Action action, long call) {
        switch (action) {
            case MUTE, UNMUTE -> realtime.mute(call, action == Action.MUTE);
            case STOP_CAMERA -> realtime.stopCamera(call);
            case HANG_UP -> realtime.end(call);
            default -> throw new IllegalArgumentException("invalid_call_control");
        }
    }

    void widgetCallAction(String key, Action action) {
        handler.post(() -> {
            Frame frame = widgetFrame();
            if (!frame.acceptsCall(key, action) || !settings.realtime() || !NativeVoiceControls.unlocked(context) ||
                    frame.scope().connection() != connectionGeneration || frame.menu().revision() != settings.revision) {
                refreshWidget(); return;
            }
            try { controlCall(action, frame.menu().call()); }
            catch (IllegalArgumentException | IllegalStateException stale) { refreshWidget(); }
        });
    }

    // Direct launcher intents carry only the opaque menu key. Resolve it against the live owner.
    ControlRequest widgetCallWindow(String key, Action action) {
        Frame frame = widgetFrame();
        if (action == null || !action.opensCallWindow() || !NativeVoiceControls.unlocked(context) ||
                !NativeVoiceWidgetProvider.acceptCallTap(frame, key, action)) return null;
        return new ControlRequest(key, action, frame.scope().connection(), frame.menu().revision(), frame.menu().call(),
            floatingOptions, SystemClock.elapsedRealtime() + 75_000);
    }

    private void requestFloatingWindow(Action action, long call, WidgetCommand command) {
        if ((controlStart != null || sessionStartId != null) && !(action.speechMode() != null && realtime.running())) {
            command.feedback(WIDGET_CHANGED); return;
        }
        ControlRequest request = new ControlRequest(null, action, connectionGeneration,
            settings.revision, call, floatingOptions, SystemClock.elapsedRealtime() + 75_000);
        floatingRequest = request;
        main.post(() -> {
            if (floatingRequest != request) return;
            if (!NativeVoiceCallActivity.launch(context, this, request)) {
                handler.post(() -> {
                    if (floatingRequest == request) {
                        floatingRequest = null;
                        command.feedback(message(action.speechMode() != null ? "resume_from_visible_app" :
                            action == Action.CAMERA ? "realtime_camera_unavailable" : "realtime_visible_app_required"));
                    }
                });
            }
        });
    }
    boolean currentControlRequest(ControlRequest request) {
        JSONObject snapshot = state;
        if (SystemClock.elapsedRealtime() >= request.expires() ||
                request.connection() != snapshot.optLong("connectionGeneration") ||
                request.revision() != snapshot.optLong("settingsRevision") ||
                request.call() != snapshot.optJSONObject("realtime").optLong("generation")) return false;
        if (request.fromWidget()) return current() == this && widgetFrame().acceptsCall(request.widgetKey(), request.action());
        return request == floatingRequest && floatingVisible() && (request.action().speechMode() != null ||
            NativeVoiceOverlayState.from(widgetFrame(), snapshot).allows(request.action()));
    }
    private void cancelSpeechSwitch() {
        ControlStart pending = speechAfterCall;
        speechAfterCall = null;
        if (pending != null) pending.reply().done(snapshot());
        if (controlStart != null && controlStart.speechMode() != null && sessionStartId != null) {
            ControlStart starting = controlStart;
            sessionStartId = null;
            controlStart = null;
            phase = "off";
            starting.reply().done(snapshot());
        }
    }

    private void beginSpeechStart(ControlStart request) {
        try {
            requireSpeechStart(request);
            if (realtime.running()) {
                cancelSpeechSwitch();
                speechAfterCall = request;
                handler.postDelayed(() -> {
                    if (speechAfterCall != request) return;
                    speechAfterCall = null;
                    request.reply().failed("voice_start_timeout", context.getString(R.string.voice_call_timeout));
                }, 15_000);
                realtime.end(request.call());
                return;
            }
            if (controlStart != null || sessionStartId != null) throw new IllegalStateException("voice_busy");
        } catch (IllegalStateException error) {
            if (speechAfterCall == request) speechAfterCall = null;
            request.reply().failed(code(error), message(code(error))); return;
        }
        controlStart = request;
        scheduleSessionStart();
    }
    private void requireSpeechStart(ControlStart request) {
        if (!request.visible().getAsBoolean() || !NativeVoiceControls.unlocked(context))
            throw new IllegalStateException("resume_from_visible_app");
        if (settings.active() || sessionStarted || binding == null || csrf == null || originId == null ||
                settings.revision != request.revision() || connectionGeneration != request.connection() ||
                state.optJSONObject("realtime").optLong("generation") != request.call())
            throw new IllegalStateException("settings_revision_conflict");
        if (!audio.hasPermission()) throw new IllegalStateException("microphone_permission_required");
        if (!speechReady()) throw new IllegalStateException("speech_configuration_required");
    }

    // A real, visible Activity must own startup throughout the permission and service handoff.
    // It never reports Chat visibility or changes the composer's foreground thread.
    void authorizeControlRequest(ControlRequest request, BooleanSupplier visible,
            BiConsumer<NativeRealtimeCameraSession, NativeRealtimeCameraSession.ScreenOff> show, Reply reply) {
        handler.post(() -> {
            if (!currentControlRequest(request) || !visible.getAsBoolean() || !NativeVoiceControls.unlocked(context)) {
                reply.failed("voice_interaction_changed", WIDGET_CHANGED); return;
            }
            Action action = request.action();
            if (action.speechMode() != null) {
                floatingRequest = null;
                beginSpeechStart(new ControlStart(action.speechMode(), request.connection(), request.revision(),
                    request.call(), visible, reply));
            } else if (action == Action.CAMERA) {
                if (floatingRequest == request) floatingRequest = null;
                openRealtimeCamera(NativeVoiceJson.object("expectedConnectionGeneration", request.connection(),
                    "expectedRealtimeGeneration", request.call()), visible, show, reply);
            } else if (request.fromWidget()) {
                realtime.checkStart(request.connection(), error -> {
                    if (error != null) reply.failed(error, message(error));
                    else checkControlTarget(request, visible, reply);
                });
            } else checkControlTarget(request, visible, reply);
        });
    }

    private void checkControlTarget(ControlRequest request, BooleanSupplier visible, Reply reply) {
        if (!currentControlRequest(request) || !visible.getAsBoolean()) {
            reply.failed("voice_interaction_changed", WIDGET_CHANGED); return;
        }
        if (request.action() != Action.CALL_THREAD) { beginControlCall(request, visible, reply); return; }
        String thread = settings.text("voiceThreadId");
        Call lookup = http.request(origin, credential, null, "GET", "/api/threads/" + Uri.encode(thread) + "/summary", null,
            (status, value, failure) -> handler.post(() -> {
                if (authenticationLost(status, request.connection()) || status != 200 ||
                        NativeVoiceWidgetDestinations.summary(value, thread) == null ||
                        !"bound".equals(value.optString("backingState"))) {
                    if (floatingRequest == request) floatingRequest = null;
                    reply.failed("realtime_default_thread_unavailable", message("realtime_default_thread_unavailable"));
                    return;
                }
                beginControlCall(request, visible, reply);
            }));
        handler.postDelayed(lookup::cancel, 5000);
    }

    private void beginControlCall(ControlRequest request, BooleanSupplier visible, Reply reply) {
        if (!currentControlRequest(request) || !visible.getAsBoolean() || !NativeVoiceControls.unlocked(context)) {
            reply.failed("voice_interaction_changed", WIDGET_CHANGED); return;
        }
        if (floatingRequest == request) floatingRequest = null;
        JSONObject args = NativeVoiceJson.object("expectedSettingsRevision", request.revision(),
            "target", request.action() == Action.CALL_THREAD ? "thread" : "responses");
        if (request.options().video()) NativeVoiceJson.put(args, "video", true);
        if (request.options().screenOff()) NativeVoiceJson.put(args, "keepSharingWithScreenOff", true);
        try {
            startRealtimeCall(args, true, new ControlStart(null, request.connection(), request.revision(), request.call(), visible, reply));
        } catch (IllegalArgumentException | IllegalStateException error) { reply.failed(code(error), message(code(error))); }
    }
    void tapFloatingIcon(Frame frame, JSONObject shown, Feedback bar) {
        if (frame.accepts(frame.token(), Action.START))
            widgetAction(frame.token(), Action.START, bar, shown.optLong("settingsRevision"));
    }
    void widgetAction(String token, Action action) { widgetAction(token, action, null); }
    void widgetAction(String token, Action action, Feedback bar) {
        widgetAction(token, action, bar, null);
    }
    private void widgetAction(String token, Action action, Feedback bar, Long tapRevision) {
        handler.post(() -> {
            if (tapRevision != null && (!floatingVisible() || !floatingTapToRecord() || tapRevision != settings.revision)) return;
            if (!widgetCurrent(token, action) || !NativeVoiceControls.unlocked(context)) { refreshWidget(); return; }
            WidgetCommand command = new WidgetCommand(bar);
            try {
                switch (action) {
                    case HOME -> {
                        checkWidgetTarget(token, settings.text("voiceThreadId"), action, command::feedback);
                        return;
                    }
                    case START, START_HANDS_FREE -> {
                        if (!canListen()) throw new IllegalStateException("voice_not_ready");
                        startBackgroundRecording(command, action == Action.START_HANDS_FREE);
                    }
                    case ENABLE_HANDS_FREE, DISABLE_HANDS_FREE -> {
                        setContinuousDictation(NativeVoiceJson.object("recordingId", active.recordingId,
                            "enabled", action == Action.ENABLE_HANDS_FREE), true);
                    }
                    case HOLD, RELEASE -> {
                        setKeepListening(NativeVoiceJson.object("recordingId", active.recordingId, "enabled", action == Action.HOLD),
                            widgetReply(command::feedback));
                        return;
                    }
                    case SEND -> {
                        Active item = active;
                        sendRecording(NativeVoiceJson.object("recordingId", item.recordingId), bar);
                        if (bar != null && item.finishReason == NativeVoiceRecording.FinishReason.SEND)
                            item.widgetCommand = command;
                    }
                    case CANCEL, END -> stopInteraction();
                    case SKIP, LISTEN -> skipByUser(action == Action.LISTEN ? command : null);
                    case STOP -> stopPlayback();
                    case RECORD -> recordDuringPlayback(command);
                    default -> { return; }
                }
                publish();
            } catch (IllegalArgumentException | IllegalStateException error) { command.feedback(message(code(error))); }
        });
    }
    void notificationAction(String action) {
        JSONObject current = snapshot(), item = current.optJSONObject("active"), recording = item == null ? null : item.optJSONObject("recording");
        JSONObject retained = current.optJSONObject("retainedVoiceTarget");
        notificationAction(action, current.optLong("connectionGeneration"), item == null ? null : item.optString("id"), recording == null ? null : recording.optString("id"),
            current.optLong("idleTargetRevision"), retained == null ? -1 : retained.optLong("revision"));
    }
    void notificationAction(String action, long expectedGeneration) {
        JSONObject current = snapshot(), item = current.optJSONObject("active"), recording = item == null ? null : item.optJSONObject("recording");
        JSONObject retained = current.optJSONObject("retainedVoiceTarget");
        notificationAction(action, expectedGeneration, item == null ? null : item.optString("id"), recording == null ? null : recording.optString("id"),
            current.optLong("idleTargetRevision"), retained == null ? -1 : retained.optLong("revision"));
    }
    void notificationAction(String action, long expectedGeneration, String interactionId, String recordingId,
        long expectedIdleTargetRevision, long expectedRetainedRevision) {
        handler.post(() -> {
            boolean headset = "headset".equals(action) || "headset_skip".equals(action) || "headset_stop".equals(action);
            try {
                if (!sessionStarted || expectedGeneration != connectionGeneration) {
                    if (headset) diagnostics.headset(Headset.STALE_SESSION);
                    return;
                }
                if (!Objects.equals(interactionId, active == null ? null : active.id) ||
                    (interactionId == null && expectedIdleTargetRevision != idleTargetRevision)) {
                    if (headset) diagnostics.headset(Headset.STALE_INTERACTION);
                    return;
                }
                if ((action.equals("skip") || action.equals("headset_skip") || action.equals("stop_playback")) ? recordingId != null :
                    !Objects.equals(recordingId, active == null ? null : active.recordingId)) {
                    if (headset) diagnostics.headset(Headset.STALE_RECORDING);
                    return;
                }
                if (headset && !settings.flag("headsetControls")) { diagnostics.headset(Headset.DISABLED); return; }
                switch (action) {
                    case "start": startBackgroundRecording(); break;
                    case "release": releaseRetainedVoiceTarget(expectedRetainedRevision); break;
                    case "send": sendRecording(NativeVoiceJson.object("recordingId", recordingId)); break;
                    case "stop": stopInteraction(); break;
                    case "stop_playback": stopPlayback(); break;
                    case "skip": skipByUser(); break;
                    case "record": recordDuringPlayback(); break;
                    case "mode": updateSettings(NativeVoiceJson.object("expectedRevision", settings.revision,
                        "patch", NativeVoiceJson.object("audioMode", settings.mode().equals("input") ? "speak" : "input")), false); break;
                    case "rearm": updateSettings(NativeVoiceJson.object("expectedRevision", settings.revision,
                        "patch", NativeVoiceJson.object("autoListen", !settings.flag("autoListen"))), false); break;
                    case "headset":
                        Headset decision = headsetPlayPause();
                        diagnostics.headset(decision);
                        break;
                    case "headset_stop": stopInteraction(); diagnostics.headset(Headset.STOP); break;
                    case "headset_skip":
                        if (active == null) {
                            boolean released = releaseRetainedVoiceTarget(expectedRetainedRevision);
                            diagnostics.headset(released ? Headset.RELEASE_TARGET : Headset.NO_MATCHING_TARGET);
                            break;
                        }
                        // A key captured during the announcement still owns this unsent start after
                        // drain, cue, or capture begins. Fresh recording keys carry an ID and return above.
                        if (active.announcementStarted && !active.playbackOrigin && active.admission == null) {
                            stopInteraction(); diagnostics.headset(Headset.STOP);
                        } else {
                            boolean handsFree = active.resume != null;
                            skipByUser(); diagnostics.headset(handsFree ? Headset.LISTEN_NOW : Headset.SKIP);
                        }
                        break;
                }
                publish();
            } catch (Exception error) {
                if (headset) diagnostics.headset(Headset.FAILED);
                report(code(error));
            }
        });
    }
    private Headset headsetPlayPause() {
        if (active == null) { startBackgroundRecording(); return Headset.START; }
        // Send owns capture drain, transcription, feedback and admission until the interaction finishes.
        // A pending keep/target edit also makes Send unavailable; this key must not discard its audio.
        if (active.finishReason == NativeVoiceRecording.FinishReason.SEND || active.recordingMutationPending || active.navigation != null) return Headset.BUSY;
        if (active.resume != null) { skipByUser(); return Headset.LISTEN_NOW; }
        if (playingSpeech()) {
            if (settings.flag("autoListen") && canRecordDuringPlayback()) { recordDuringPlayback(); return Headset.RECORD_REPLY; }
            skip(); return Headset.SKIP;
        }
        if (active.keepListening && active.recordingId != null && !phase.equals("arming")) {
            if (sendRecordingBlockedReason() != null) return Headset.SEND_BLOCKED;
            sendRecording(NativeVoiceJson.object("recordingId", active.recordingId));
            return Headset.SEND;
        }
        stopInteraction(); return Headset.STOP;
    }
    void openWidgetThread(String token) {
        handler.post(() -> {
            // Resolve the displayed destination on the owner. A stale bar can only open the app.
            if (!widgetCurrent(token, Action.OPEN_THREAD)) { refreshWidget(); return; }
            requestOpen(widget.scope().target(), profileId, origin, identity);
        });
    }
    void openThread(String threadId, String profileId, String serverOrigin, String expectedIdentity) {
        handler.post(() -> requestOpen(threadId, profileId, serverOrigin, expectedIdentity));
    }
    private void requestOpen(String threadId, String profile, String serverOrigin, String expectedIdentity) {
        pendingOpenThread = threadId; pendingOpenProfile = profile;
        pendingOpenOrigin = serverOrigin; pendingOpenIdentity = expectedIdentity;
        deliverPendingOpen();
    }
    private void deliverPendingOpen() {
        if (pendingOpenProfile != null && pendingOpenProfile.equals(profileId) && pendingOpenOrigin != null && pendingOpenOrigin.equals(origin) &&
            pendingOpenIdentity != null && pendingOpenIdentity.equals(identity) && pendingOpenThread != null && !observers.isEmpty() && binding != null) {
            emit("openThread", NativeVoiceJson.object("threadId", pendingOpenThread, "profileId", pendingOpenProfile,
                "serverOrigin", pendingOpenOrigin, "identity", pendingOpenIdentity, "connectionGeneration", connectionGeneration));
            pendingOpenThread = null; pendingOpenProfile = null; pendingOpenOrigin = null; pendingOpenIdentity = null;
        }
    }
    void credentialChanging(String profile, String serverOrigin) throws Exception {
        if (profile == null || !profile.matches("[A-Za-z0-9._:-]{1,160}")) throw new IllegalArgumentException("credential_profile_invalid");
        final String normalizedOrigin = serverOrigin == null ? null : NativeVoiceSettings.origin(serverOrigin);
        CountDownLatch done = new CountDownLatch(1);
        handler.post(() -> {
            try { if (profile.equals(profileId) && (normalizedOrigin == null || normalizedOrigin.equals(origin))) disconnect(true); }
            finally { done.countDown(); }
        });
        if (!done.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("voice_disconnect_timeout");
    }
    /** Profile removal disconnects that profile and deletes its thread selections and input journals on the owner thread. */
    void profileRemoved(String profile) throws Exception {
        if (profile == null || !profile.matches("[A-Za-z0-9._:-]{1,160}")) throw new IllegalArgumentException("credential_profile_invalid");
        CountDownLatch done = new CountDownLatch(1); AtomicReference<Exception> failure = new AtomicReference<>();
        handler.post(() -> {
            if (profile.equals(profileId)) disconnect(true);
            dictationWork(() -> { dictations.removeProfile(profile); return null; }, (ignored, diskFailure) -> {
                try {
                    if (diskFailure != null) failure.set(diskFailure);
                    try { store.removeProfile(profile); }
                    catch (Exception error) { if (failure.get() == null) failure.set(error); else failure.get().addSuppressed(error); }
                } finally { done.countDown(); }
            });
        });
        if (!done.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("voice_disconnect_timeout");
        if (failure.get() != null) throw failure.get();
    }
    private JSONArray recoveryState() {
        JSONArray result = new JSONArray();
        if (binding == null) return result;
        try {
            // Served from the store's in-memory journal; snapshots do not decrypt records.
            JSONArray entries = store.summaries(binding);
            for (int i = 0; i < entries.length(); i++) {
                JSONObject entry = entries.getJSONObject(i);
                String id = entry.optString("mutationId"), key = binding + "\n" + id;
                if (recordingOwner(entry) != null) continue;
                Recovery recovery = recoveries.get(key);
                result.put(NativeVoiceJson.object("mutationId", id, "threadId", entry.optString("threadId"),
                    "status", waitingClientAdmissions.contains(key) ? "prepared" : preparingAdmissions.contains(key) ? "prepared" : admissions.containsKey(key) ? "possiblySubmitted" : recovery != null && recovery.call != null ? "reconciling" : "uncertain",
                    "cancelled", entry.optBoolean("cancelled") || cancelledAdmissions.contains(key)));
            }
        } catch (Exception ignored) {}
        return result;
    }
    private boolean canListen() {
        return sessionStarted && speechReady() && binding != null && csrf != null && clientConnectionToken != null && settings.active() && audio.hasPermission();
    }
    private String readiness() {
        if (profileId == null) return "disconnected";
        if (dictationStorageError) return "storageUnavailable";
        if (binding == null || csrf == null || clientConnectionToken == null) return phase.equals("error") ? "error" : "connecting";
        if (!settings.active()) return "off";
        if (!audio.hasPermission()) return "permissionRequired";
        if (!speechReady()) return "speechConfigurationRequired";
        if (!sessionStarted) return sessionStartId == null ? "needsResume" : "starting";
        // Notifications require a live stream with known policy; explicit recording does not.
        if (!policyKnown) return streamFailures == 0 ? "notificationsConnecting" : "notificationsUnavailable";
        return "ready";
    }
    private boolean canRetargetRecording() {
        return active != null && phase.equals("listening") && !active.stopped && !active.captureStopping &&
            !active.endpointReached && !active.recordingMutationPending;
    }
    private String sendRecordingBlockedReason() {
        if (active == null || active.stopped || active.recordingId == null || !phase.equals("listening") || active.captureStopping || active.endpointReached)
            return "voice_not_listening";
        return active.recordingMutationPending || active.navigation != null ? "recording_operation_pending" : null;
    }
    private String keepListeningBlockedReason() {
        if (active == null || active.recordingId == null || !phase.equals("listening") || active.captureStopping || active.endpointReached) return "not_capturing";
        if (dictationStorageError) return "storage_unavailable";
        if (active.recordingMutationPending || active.navigation != null || dictationLoading || dictationOperationPending) return "operation_pending";
        if (retainedDictation != null && !retainedDictation.id.equals(active.recordingId)) return "saved_recording_pending";
        if (!speechReady()) return "configuration_unavailable";
        return null;
    }
    private JSONObject recordingRecoveryState() {
        NativeDictationStore.Recording record = retainedDictation;
        if (record == null || active != null && record.id.equals(active.recordingId) && !active.recoveryRecognition && !active.recoverySend) return null;
        boolean busy = dictationLoading || dictationOperationPending || active != null && record.id.equals(active.recordingId);
        String stage = active != null && record.id.equals(active.recordingId) && (active.recoveryRecognition || active.recoverySend) ?
            active.recoveryRecognition ? "recognizing" : "admitting" : record.stage;
        if (stage.equals("capturing") || stage.equals("finishing") || stage.equals("recognizing") && !activeRecovery(record.id)) stage = "interrupted";
        JSONObject entry = linkedAdmissionSummary(record);
        String mutationId = entry == null ? record.mutationId : entry.optString("mutationId");
        JSONObject admission = null; boolean sendPending = false;
        if ((record.handedOff || entry != null) && mutationId != null) {
            String key = record.binding + "\n" + mutationId;
            Recovery recovery = recoveries.get(key);
            String status = stage.equals("rejected") ? "rejected" : waitingClientAdmissions.contains(key) ? "prepared" :
                preparingAdmissions.contains(key) ? "prepared" : admissions.containsKey(key) ? "possiblySubmitted" : recovery != null && recovery.call != null ? "reconciling" : "uncertain";
            boolean pending = preparingAdmissions.contains(key) || admissions.containsKey(key) || waitingClientAdmissions.contains(key) || recovery != null && recovery.call != null;
            sendPending |= pending;
            if (!stage.equals("rejected") && !stage.equals("unavailable")) stage = pending ? "admitting" : "ready";
            admission = NativeVoiceJson.object("mutationId", mutationId, "status", status,
                "cancelled", cancelledAdmissions.contains(key) || entry != null && entry.optBoolean("cancelled"));
        }
        return NativeVoiceJson.object("recordingId", record.id, "revision", record.revision,
            "threadId", record.config.length() == 0 && entry != null ? entry.optString("threadId") : record.threadId,
            "threadTitle", record.threadTitle, "stage", stage, "reason", recordingReason(record.reason),
            "hasUnrecognizedAudio", !record.complete(), "captureIncomplete", record.captureIncomplete,
            "canRetryRecognition", !busy && !dictationStorageError && active == null && !record.complete() && !record.handedOff && !record.overflow() &&
                !stage.equals("unavailable") && canListen() && retryConfigurationMatches(record),
            "canSend", !settings.realtime() && !busy && !dictationStorageError && !sendPending && (record.handedOff || active == null) && record.complete() && !blank(record.text) && !record.overflow() &&
                !stage.equals("rejected") && !stage.equals("unavailable") && csrf != null && clientConnectionToken != null,
            "canCopyRecognizedText", !busy && !blank(record.text), "canDiscard", canDiscardRecording(record), "admission", admission);
    }
    private void publish() {
        if (active == null && dictationStorageError && !savedDictationBlocks()) phase = "error";
        if (active == null && binding != null && !dictationLoading && !phase.equals("starting") && !phase.equals("error"))
            phase = !settings.active() || !sessionStarted ? "off" : savedDictationBlocks() ? "recordingRecovery" : "idle";
        // Ordinary viewed targets survive backgrounding, including after release, unpinning or session startup.
        // An existing voice destination keeps priority when active work finishes or context is resent.
        if (active == null && phase.equals("idle") && nativeVisible && foregroundVisible &&
            nextRecordingTarget == null && retainedVoiceTarget == null) retainVoiceTarget(foregroundThread, foregroundTitle);
        JSONObject recording = active == null || active.recordingId == null ? null : NativeVoiceJson.object("id", active.recordingId,
            "keepListening", active.keepListening, "reconnecting", active.reconnecting);
        if (recording != null && phase.equals("listening") && active.capturePolicy != null && active.capturePolicy.sawSpeech())
            NativeVoiceJson.put(recording, "speechDetected", true);
        JSONObject current = active == null ? null : NativeVoiceJson.object("id", active.id, "eventKind", active.event,
            "threadId", active.noticeThread, "threadTitle", active.noticeTitle, "recognitionThreadId", active.targetId,
            "recognitionThreadTitle", active.targetTitle, "automatic", active.automatic, "recording", recording);
        if (active != null && active.continuous) NativeVoiceJson.put(current, "continuous", true);
        boolean retargetPlayback = false;
        if (active != null) {
            NativeVoiceAudio.Monitor monitor = audio.monitor(active.ttsId);
            if (monitor.armed()) active.monitorStarted = true;
            retargetPlayback = canRetargetInterruption(monitor);
            boolean handingOff = active.monitorId != null && (phase.equals("validating") || phase.equals("arming"));
            boolean armed = monitor.armed() || handingOff;
            // Record reply still uses the chosen thread when disarmed. Continuous Listen now
            // resumes its reserved destination, so revert to displaying the spoken thread.
            if (armed || retargetPlayback || playingSpeech() && active.resume == null && !Objects.equals(active.replyThread, active.noticeThread))
                NativeVoiceJson.put(current, "interruption", NativeVoiceJson.object(
                    "armed", armed,
                    "threadId", handingOff ? active.targetId : active.replyThread,
                    "threadTitle", handingOff ? active.targetTitle : active.replyTitle,
                    "speechDetected", handingOff && active.interrupted() || monitor == NativeVoiceAudio.Monitor.SPEECH));
        }
        String readiness = readiness(), blocked = keepListeningBlockedReason();
        boolean ready = readiness.equals("ready");
        JSONObject next = NativeVoiceJson.object("version", 35, "connectionGeneration", connectionGeneration, "idleTargetRevision", idleTargetRevision,
            "profileId", profileId, "serverOrigin", origin, "identity", identity, "originClientId", originId, "clientConnectionToken", clientConnectionToken,
            "settingsRevision", settings.revision, "settings", settings.value, "phase", phase, "ready", ready, "realtime", realtime.state(),
            "speech", NativeVoiceJson.object("credentialConfigured", speechCredential != null, "catalogStatus", catalogStatus,
                "earlyReplyPlayback", earlyPreferences.mode, "earlyReplyRevision", earlyPreferences.revision,
                "dictationEnvironment", dictationEnvironment.snapshot(),
                "audioQuality", uploadPreferences.audioQuality, "audioQualityRevision", uploadPreferences.revision,
                "catalog", speechCatalog == null ? null : NativeSpeechCatalog.picker(speechCatalog), "error", catalogError == null ? null : message(catalogError)),
            "readiness", readiness, "foreground", NativeVoiceJson.object("visible", foregroundVisible, "threadId", foregroundThread, "threadTitle", foregroundTitle,
                "composerAvailable", foregroundComposerAvailable),
            "active", current, "nextRecordingTarget", nextRecordingTarget, "retainedVoiceTarget", retainedVoiceTarget, "queue", queue.state(), "actions", NativeVoiceJson.object("canStart", canListen() && active == null && !blockingDictation() && !defaultHeldBlocked(),
                "canStop", active != null && !active.recoveryRecognition && !active.recoverySend, "canSkip", playingSpeech() || waitingForUpdate(),
                "canReleaseRetainedTarget", canReleaseRetainedTarget(),
                "canRecordDuringPlayback", canRecordDuringPlayback(),
                "canRetarget", retargetPlayback || canRetargetRecording(),
                "canSetKeepListening", blocked == null, "keepListeningBlockedReason", blocked,
                "canSend", sendRecordingBlockedReason() == null,
                "canResume", binding != null && csrf != null && settings.active() && speechReady() && !sessionStarted && sessionStartId == null),
            "recordingRecovery", recordingRecoveryState(), "recovery", recoveryState(), "errors", NativeVoiceJson.array(errors));
        // Unchanged state is not republished: no bridge event, notification update or media session churn per PCM chunk.
        String fingerprint = next.toString();
        if (fingerprint.equals(published)) {
            // The private service session is deliberately absent from the WebView snapshot.
            if (!Objects.equals(widget.scope().session(), sessionStarted ? attachedSessionId : null)) {
                publishWidget(next);
                updateFloating();
            }
            return;
        }
        published = fingerprint;
        // Elapsed time travels with a snapshot, but must never cause a publication by itself.
        NativeVoiceJson.put(next.optJSONObject("realtime"), "timing", realtime.timing());
        sampledAt = SystemClock.elapsedRealtime();
        NativeVoiceJson.put(next, "stateRevision", ++stateRevision);
        state = next;
        publishWidget(next);
        updateFloating();
        emit("stateChanged", snapshot());
        NativeVoiceRuntimeService currentService = service;
        if (currentService != null) { JSONObject snapshot = snapshot(); main.post(() -> currentService.render(snapshot)); }
    }
    private void emit(String name, JSONObject value) { main.post(() -> { for (Observer observer : observers) observer.event(name, value); }); }
    private void report(String code) {
        report(code, null);
    }
    private void report(String code, String diagnostic) {
        String detail = diagnostic == null || blank(diagnostic) ? message(code) : diagnostic;
        JSONObject error = NativeVoiceJson.object("code", code, "message", detail);
        errors.addLast(error); while (errors.size() > 8) errors.removeFirst(); publish();
        emit("runtimeError", NativeVoiceJson.object("code", code, "message", detail, "connectionGeneration", connectionGeneration,
            "profileId", profileId, "serverOrigin", origin, "identity", identity));
    }
    /** Matches ECMAScript String.prototype.trim(), which the server uses to reject blank input. */
    static boolean blank(String text) {
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            boolean whitespace = (c >= 0x09 && c <= 0x0d) || c == 0x20 || c == 0xa0 || c == 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
                c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f || c == 0x3000 || c == 0xfeff;
            if (!whitespace) return false;
        }
        return true;
    }
    /** Bounded exponential reconnect and reconciliation delay: 2 s doubling to at most 60 s. */
    static long backoff(int failures) { return Math.min(60000L, 2000L << Math.min(5, Math.max(0, failures - 1))); }
    /** Successful finishing boundaries are bookkeeping, not user-facing failures. */
    static String recordingReason(String reason) {
        if (reason == null || reason.equals("retry") || reason.equals("send") || reason.equals("automatic")) return null;
        switch (reason) {
            case "microphone_device_unavailable": case "microphone_route_failed": return "Microphone unavailable.";
            case "headset_interrupted": return "Stopped from headset.";
            case "audio_focus_lost": return "Audio interrupted by another app.";
            case "voice_off": return "Voice turned off.";
            case "connection_changed": return "Sedes connection changed.";
            case "service_stopped": case "recording_interrupted": return "Recording interrupted.";
            default: return message(reason);
        }
    }
    static String message(String code) {
        switch (code) {
            case "realtime_mode_required": return "Select Realtime before starting a call.";
            case "realtime_recording_pending": return "Finish or cancel the recording before switching to Realtime.";
            case "realtime_default_thread_required": return "Set a default thread before starting a call.";
            case "realtime_default_thread_unavailable": return "The default thread is unavailable.";
            case "realtime_reply_tools_unavailable": return "Enable both voice tools in the default thread’s Agent tools, or choose Automatic replies.";
            case "realtime_reply_runtime_unavailable": return "The default thread’s backend can’t run voice reply tools. Check its status in Settings or choose Automatic replies.";
            case "realtime_registration_required": return "Connect this device to Sedes before starting a call.";
            case "realtime_call_unavailable": return "Realtime calls are unavailable on this Sedes server.";
            case "realtime_visible_app_required": return "Keep Sedes or the call window visible until the call starts.";
            case "realtime_microphone_permission_required": return "Allow microphone access before starting a call.";
            case "realtime_call_in_progress": return "A Realtime call is already in progress.";
            case "realtime_call_not_active": return "The Realtime call is not active yet.";
            case "realtime_call_changed": return "The Realtime call has changed.";
            case "realtime_camera_unavailable": return "Camera sharing is unavailable for this call.";
            case "realtime_audio_failed": return "Android could not set up call audio.";
            case "realtime_phone_mic_unavailable": return "Android could not confirm the phone microphone. Check Audio routing under Realtime calls and try again.";
            case "realtime_output_disconnected": return "The media output disconnected. The call ended to keep it private.";
            case "realtime_start_failed": return "Sedes could not start the Realtime call.";
            case "realtime_responses_unavailable": return "The selected GPT model or its tools are unavailable. Check the server’s OpenAI project access or choose another model.";
            case "realtime_start_timeout": return "The Realtime call did not connect in time.";
            case "realtime_lease_expired": return "Sedes stopped responding. The Realtime call ended.";
            case "realtime_media_disconnected": return "Call audio disconnected.";
            case "realtime_call_ended": return "Sedes ended the Realtime call.";
            case "composer_handoff_changed": return "That voice handoff is no longer current.";
            case "composer_handoff_unclaimed": return "Accept the voice handoff before completing it.";
            case "composer_handoff_unavailable": return "The chat draft could not receive this speech. Review the saved recording before sending.";
            case "composer_submission_uncertain": return "The chat submission has not been confirmed. Playback can continue; check the chat for its status.";
            case "recording_changed": return "That recording is no longer current.";
            case "voice_interaction_changed": return "That voice interaction has already ended.";
            case "recording_revision_conflict": return "The saved recording changed. Refresh and try again.";
            case "recording_operation_pending": return "Wait for the current recording action to finish.";
            case "recording_settings_busy": return "Finish or cancel the recording before changing recognition settings.";
            case "saved_recording_pending": return "Send or discard the saved recording before using Keep listening again.";
            case "recording_recovery_required": return "Use the saved recording controls to manage this input.";
            case "recording_retry_unavailable": return "This recording has no audio available to retry.";
            case "recording_send_unavailable": return "Complete recognition before sending the saved recording.";
            case "recording_text_unavailable": return "This recording has no recognized text to copy.";
            case "copy_failed": return "The recognized text could not be copied to the clipboard.";
            case "expired": return "The requested voice start expired before recording began.";
            case "client_action_superseded": return "A newer action cancelled the requested voice start.";
            case "stopped": return "Recognition stopped.";
            case "skipped": return "Playback skipped.";
            case "record_during_playback": return "Playback stopped to record a reply.";
            case "audio_focus_lost": return "Another app took audio focus.";
            case "voice_off": return "Voice was turned off.";
            case "service_stopped": return "Android stopped the voice service.";
            case "auto_listen_disabled": return "Automatic listening was turned off.";
            case "audio_mode_changed": return "The voice mode changed.";
            case "voice_filter_changed": return "Voice notification settings changed.";
            case "notification_connection_lost": return "The notification connection was interrupted.";
            case "notification_policy_changed": return "The notification policy changed.";
            case "invalid_notification_policy": return "The notification policy could not be read.";
            case "headset_interrupted": return "The headset stopped recording.";
            case "recording_interrupted": case "dictation_interrupted": return "Recording stopped.";
            case "dictation_storage_unavailable": case "dictation_storage_corrupt": return "The saved recording could not be read from private storage.";
            case "dictation_storage_full": return "Recording storage is full. Resolve saved recordings in their original profiles or remove an unused profile.";
            case "dictation_storage_capacity": return "The saved recording's metadata exceeds the storage limit.";
            case "dictation_audio_capacity": return "Recording stopped because too much audio is waiting for recognition. Retry the saved audio when the speech service is available.";
            case "dictation_segment_capacity": return "Recording stopped because too many audio segments are waiting for recognition. Retry the saved audio when the speech service is available.";
            case "dictation_capture_backpressure": return "Recording stopped because captured audio could not be saved quickly enough.";
            case "dictation_text_overflow": case "dictation_text_limit": case "dictation_segment_text_limit": return "The recognized text exceeds the input size limit. Copy the text to use it in smaller parts.";
            case "dictation_delete_failed": case "dictation_temporary_cleanup_failed": return "Saved recording files could not be removed. Retry the voice connection to finish cleanup.";
            case "dictation_directory_unavailable": case "dictation_replace_failed": case "dictation_store_closed": return "This device's private recording storage is unavailable. Retry the voice connection.";
            case "dictation_discarded": return "That saved recording has already been discarded.";
            case "dictation_stale": case "dictation_attempt_stale": case "dictation_segment_stale": return "The saved recording changed before this action finished. Refresh and try again.";
            case "dictation_not_capturing": case "dictation_not_finished": case "dictation_finish_invalid": case "dictation_invalid_state":
                return "The recording is not ready for this action. Refresh its saved recording controls.";
            case "dictation_not_deliverable": case "dictation_request_missing": return "The saved recording is not ready to send. Complete recognition first.";
            case "dictation_record_limit": return "A saved recording already occupies this profile. Resolve it before recording again.";
            case "dictation_segment_incompatible": return "The saved audio segment exceeds this speech service's recognition limits.";
            case "dictation_configuration_invalid": case "dictation_config_invalid": case "dictation_limits_invalid":
                return "The saved recording's speech configuration is invalid. Check Voice settings.";
            case "dictation_attempt_invalid": case "dictation_binding_invalid": case "dictation_identity_conflict": case "dictation_identity_invalid":
            case "dictation_intent_invalid": case "dictation_pcm_invalid": case "dictation_capture_invalid": case "dictation_preference_invalid":
            case "dictation_prefix_invalid": case "dictation_read_invalid": case "dictation_reason_invalid": case "dictation_record_invalid":
            case "dictation_request_invalid": case "dictation_retirement_conflict": case "dictation_retirement_missing":
            case "dictation_segment_invalid": case "dictation_segment_order": case "dictation_segments_invalid": case "dictation_stage_invalid":
            case "dictation_target_invalid": case "dictation_terminal_invalid": case "dictation_text_invalid":
                return "The saved recording's data is inconsistent. Copy any available recognized text or discard the recording.";
            case "dictation_flush_timeout": return "Saving the captured audio took too long. The durable audio remains available.";
            case "timeout": return "The listening time limit was reached. Send the saved recording when ready.";
            case "send_interrupted": return "Recognition was interrupted while sending. Review and send the saved recording when complete.";
            case "dictation_reconnect_exhausted": return "Recognition retries stopped. Retry the saved audio when the service is available.";
            case "dictation_reconnect_timeout": return "The speech service remained unavailable for too long. Retry the saved audio when it is available.";
            case "dictation_finalization_conflict": return "The saved recording and its input request do not match.";
            case "speech_transcription_model_unsupported": return "This transcription model does not support Keep listening.";
            case "speech_server_configuration_unsupported": return "This speech server does not provide the recognition limits required for recording.";
            case "speech_audio_quality_invalid": return "Choose a supported recording quality.";
            case "speech_audio_quality_unsupported": return "This speech server or model does not support the selected recording quality. Choose Original or a server with Opus support.";
            case "early_reply_released": return "Early speech ended. The completed reply can resume playback.";
            case "early_reply_revision_conflict": return "Early reply playback changed. Refresh settings and try again.";
            case "early_reply_playback_invalid": return "Choose a supported early reply playback setting.";
            case "audio_quality_revision_conflict": return "Recording quality changed. Refresh settings and try again.";
            case "speech_audio_encoder_unavailable": return "An Opus encoder is unavailable on this device. Choose Original recording quality.";
            case "speech_audio_encoder_failed": return "Audio encoding failed. The saved recording can be retried with Original quality.";
            case "recognition_upload_timeout": return "Uploading the recording took too long. Retry saved audio with Low bandwidth quality when supported.";
            case "recognition_session_timing_unsupported": return "The speech service session limit is too short for the selected recognition timeout.";
            case "voice_target_required": return "Choose a thread for voice input.";
            case "voice_busy": return "Stop the current voice interaction before recording.";
            case "voice_not_ready": return "Voice is not ready yet.";
            case "voice_not_listening": return "Voice is not recording.";
            case "voice_not_speaking": return "Voice is not speaking.";
            case "voice_reply_empty": return "This response has no text to speak.";
            case "voice_queue_full": return "The voice queue is full. Try again after current speech finishes.";
            case "connection_changed": return "The Sedes connection changed before the voice action finished.";
            case "client_connection_replaced": return "Client controls moved to another window. Retry the voice connection to use this device.";
            case "authentication_required": return "Pair this Sedes connection before using voice.";
            case "connection_unavailable": return "Sedes could not be reached for voice. Check the connection, then retry.";
            case "session_unavailable": return "Sedes did not start a voice session. Retry the voice connection.";
            case "credential_storage_unavailable": return "This device's secure credential storage could not be read. Retry the voice connection.";
            case "voice_storage_unavailable": return "This device's private voice storage is unavailable.";
            case "voice_settings_reset": return "Saved voice settings could not be read and were reset to defaults.";
            case "voice_dictation_environment_reset": return "Saved dictation environment could not be read and was reset to Quiet.";
            case "voice_audio_quality_reset": return "Saved recording quality could not be read and was reset to Original. Other voice settings were preserved.";
            case "voice_journal_reset": return "Pending voice input recovery records could not be read and were cleared.";
            case "voice_journal_capacity": return "Too many voice inputs are awaiting recovery. Resume or discard them in Voice settings.";
            case "connection_identity_changed": return "The Sedes identity changed. Refresh the connection before using voice.";
            case "settings_revision_conflict": return "Voice settings changed. Refresh and try again.";
            case "microphone_permission_required": return "Allow microphone access from the visible app.";
            case "speech_configuration_required": return "Choose a speech endpoint, models and voice, and add the required credential.";
            case "speech_configuration_changed": return "Speech settings changed before this action finished.";
            case "speech_credential_storage_unavailable": return "This device's secure speech credential storage could not be read.";
            case "speech_credential_cleanup_failed": return "Obsolete speech credentials could not be removed from this device. Retry the voice connection when device storage is available.";
            case "speech_test_replaced": return "A newer speech settings check replaced this one.";
            case "speech_discovery_unavailable": return "The speech service could not be reached for model discovery.";
            case "speech_discovery_invalid": return "The speech service returned an unreadable model catalog.";
            case "speech_discovery_cancelled": return "Speech model discovery was cancelled.";
            case "client_protocol_mismatch": return "Update Sedes and this Android app to matching versions.";
            case "notification_stream_rejected": return "Sedes rejected the voice notification stream. Voice keeps retrying; recording remains available.";
            case "notification_policy_unavailable": return "Sedes did not send notification policy. Voice keeps retrying; recording remains available.";
            case "invalid_notification_frame": return "Sedes sent a voice notification this app could not read.";
            case "input_outcome_uncertain": return "Input delivery is uncertain. Sedes keeps checking; Resume retries the same input and Discard removes it.";
            case "input_rejected": return "Sedes rejected the recognized input. It was not delivered.";
            case "input_recovery_not_found": return "That voice input is no longer awaiting recovery.";
            case "input_failed": return "Sedes received the input but could not deliver it to the agent.";
            case "input_recovery_required": return "Sedes received the input, but its delivery requires recovery in the thread.";
            case "input_cancelled": return "The received input was cancelled in Sedes.";
            case "speech_authentication_failed": case "recognition_authentication_failed": return "The speech service rejected its credential. Check the credential in Voice settings.";
            case "speech_rate_limited": case "recognition_rate_limited": return "The speech service is rate limited. Try again shortly.";
            case "speech_quota_exceeded": case "recognition_quota_exceeded": return "The speech service account has no available quota. Update its billing or credits before retrying.";
            case "speech_http_error": case "recognition_http_error": return "The speech service rejected the request. Check its models and configuration.";
            case "speech_network_error": case "recognition_network_error": case "recognition_disconnected": return "The speech service connection was interrupted. Try again.";
            case "recognition_handshake_timeout": return "The speech service did not configure recognition in time.";
            case "recognition_protocol_error": case "recognition_unexpected_binary": return "The speech service sent a recognition message this app could not read.";
            case "recognition_message_limit": return "The speech service sent a recognition message larger than the allowed limit.";
            case "recognition_model_busy": case "recognition_server_busy": return "The speech service is busy. Recognition will retry while audio remains safely saved.";
            case "recognition_session_expired": case "recognition_session_budget": return "The speech session expired. Retry recognition of the saved audio.";
            case "recognition_session_lifetime_invalid": return "The speech service returned an invalid recognition session lifetime.";
            case "recognition_invalid_attempt": case "recognition_invalid_commit": return "The speech service could not match this recognition attempt. Retry the saved audio.";
            case "recognition_invalid_timeout": return "The recognition timeout is outside the supported range.";
            case "recognition_invalid_duration": case "recognition_invalid_pcm": return "The captured audio is not valid for recognition.";
            case "recognition_buffer_limit": return "The audio exceeds the speech service's recognition buffer limit.";
            case "recognition_request_timeout": return "The speech service did not respond to recognition in time.";
            case "recognition_provider_error": return "The speech service could not transcribe this recording.";
            case "speech_invalid_content_type": return "The speech service returned an unsupported audio format.";
            case "speech_timeout": return "Speech did not finish in time.";
            case "recording_announcement_timeout": return "The recording thread announcement did not finish in time.";
            case "speech_duration_limit": return "This speech request exceeded the ten-minute audio limit. Reduce the speech text limit to split it into smaller requests.";
            case "speech_storage_limit": return "This speech request exceeded the bounded audio storage limit.";
            case "speech_storage_unavailable": return "Speech could not be buffered in this device's private cache.";
            case "audio_focus_unavailable": return "Another app is using audio. Voice could not take audio focus.";
            case "empty_pcm_stream": return "The speech service returned no audio.";
            case "playback_drain_timeout": return "Speech audio did not finish playing in time.";
            case "invalid_pcm": return "The speech service sent audio this app cannot play.";
            case "interruption_timeout": return "The spoken thread took too long to accept recording. Please repeat your reply.";
            case "microphone_device_unavailable": return "The selected microphone is unavailable. Choose another input in Voice settings.";
            case "microphone_route_failed": return "Android could not route recording to the selected microphone.";
            case "microphone_silenced": return "Android silenced the microphone. Check microphone access or close other recording apps.";
            case "microphone_format_unavailable": return "The selected microphone could not record 24 kHz mono audio.";
            case "microphone_limit_reached": return "The recording reached its maximum length.";
            case "recognition_failed": return "Speech could not be recognized.";
            case "recognition_timeout": case "recognition_capture_timeout": case "recognition_result_timeout": return "Speech recognition did not finish in time.";
            case "recognition_cue_timeout": return "The recognition start cue did not finish playing.";
            case "recognition_transport_overflow": return "Recorded audio could not be sent to the speech service fast enough.";
            case "recognized_text_too_large": return "The recognized text exceeds the input size limit.";
            case "resume_from_visible_app": case "foreground_start_rejected": return "Resume voice from the visible app.";
            case "target_unavailable": return "The selected thread is unavailable for voice input.";
            case "target_start_timeout": return "The selected thread took too long to become ready for voice input.";
            case "invalid_input_context": return "Sedes returned thread state this app could not read.";
            default:
                if (code.startsWith("microphone_")) return "The microphone could not record (" + code + ").";
                if (code.startsWith("playback_") || code.startsWith("speech_")) return "Speech playback failed (" + code + ").";
                return "Voice could not complete this action (" + code + ").";
        }
    }
}
