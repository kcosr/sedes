# Native voice and direct input

This reference describes the Android service and shared voice contracts. The
[Electron runtime](#electron-runtime) uses those contracts during the desktop
application session, with its own audio and speech transport and no durable
recording recovery.

Native voice bridge v35 allows a connected Android sender to report
`videoSharing` during standby. The camera command authorizes immediate
sharing. Electron remains audio-only.

The bridge carries device-local `realtimeGain` (integer percent,
0–200, default 100) and Android's `realtimeAudioRouting` (`automatic` or
`media_phone_mic`). The selected route and cue volume are fixed at reservation.
Saving gain updates incoming audio for either call target, including during
setup and standby. Neither setting travels to the server.

Android normally uses a communication route. Media output leaves Android in
charge of the media destination and uses media attributes for focus, cues
and WebRTC playout. The phone mic uses `VOICE_RECOGNITION` with software echo
cancellation and noise suppression. WebRTC exposes no recorder session ID.
When the recorder starts, Sedes keeps input muted until it identifies one
new, unsilenced recording on a built-in mic. It checks that session on
recording changes and repeats verification after unmuting or regaining
focus. A silenced, missing or unknown input gets up to two seconds to
recover with the microphone muted. Only the same session can resume.
A different microphone type, ambiguous initial capture or Android's
`ACTION_AUDIO_BECOMING_NOISY` warning ends the call immediately. Android
delivers routing events asynchronously.

Android Realtime calls retain the WebRTC peer, lease and user mute setting
through transient audio focus changes. A duck request reduces the remote
audio track to 35% of the selected gain. A transient loss immediately
silences both directions, stops recording and playout on the media worker,
defers route changes and skips local tones. When focus returns, the worker
refreshes the route and applies the current mute setting. Video authorization
and the server's inactivity policy remain independent. Permanent loss ends
the call.

The generation-fenced Realtime call snapshot includes provider standby.
A connected call enters standby
status on a provider pause event. A resume event or a nonempty input or output
transcript clears it. The server reads these events on its sideband and returns
the latest standby state with each heartbeat.
The connected phase continues to authorize microphone, mute and hangup.

Native voice bridge v33 carries `realtime.timing` as elapsed active, standby
and video milliseconds for a connected local call. In every other phase it is
`null`. Android and Electron start a monotonic clock on media authorization,
record transitions on existing heartbeats, and sample the current phase for
the WebView or renderer. Muting leaves the clock running. Android resamples
on foreground reads and WebView reattachment without publishing timer events.

The Voice bar anchors each new sample to its own monotonic clock. It rounds
the combined [call estimate](../operator/clients/voice.md#gpt-live-calls-on-android-and-electron)
to the nearest cent. After the first half cent the amount changes every
12 active audio, about 8.6 active video or 30 standby seconds. Video time
is a subset of active time. A rate change preserves fractional cents.
Only the visible breakdown updates durations every second. Returning to the
foreground refreshes the display. **Show call cost** defaults on and uses
the device's Voice bar preferences across connections. Hiding the amount
removes the display timer. The call controller retains elapsed time in
memory until the call ends. Cost display adds no network requests.

Client protocol 226 includes `realtimeCallStartup` in the principal's
application preferences. At reservation the server snapshots startup,
standby and inactivity settings. The default `quiet` starts immediately
with an instruction to skip the greeting. `greet` supplies a developer
message in the initial Live session input. Only `speech` sets a speech
wake policy, and only that mode with Standby enabled sets `idle_timeout_s`.
Audio mode persists as a device preference. The initiating client supplies a
target at call start. For a thread call, it reads the default thread from the
authenticated connection's preferences. The server-side lease binds either
call target to the principal and initiating client. The client renews it while
its media connection is eligible and closes local media on expiry. Sedes
exchanges WebRTC setup descriptions with OpenAI and processes transcript and
delegation events on an authenticated sideband. It retains only the transcript
fragments needed to identify the current thread request. Inputs delegated to
the default thread and its replies appear in the ordinary thread transcript.

Client protocol 217 adds an optional camera state to the lease heartbeat
and a call-owner-only `POST /api/realtime-voice/calls/:callId/camera`.
Android reads the device preference at call start. Only opted-in Android
offers reserve a send-only H.264 transceiver. The server checks the media
section, platform and model before session creation. Only a matching
receive-only answer enables the camera protocol. Audio-only calls use the
selected delegation mode without camera instructions or video signaling.

Both Android bars open the non-exported `NativeRealtimeCameraActivity`
in its own task with a single-use launch token. The window starts
transparent. It requests camera access while focused and enters
picture-in-picture (PiP) itself, so expanding returns to the same camera.
Capture waits for confirmed PiP entry or a focused full-screen window
when PiP is unavailable. The permission prompt and PiP transition have
separate time limits. Locking during either step cancels startup.
The renderer and all frame transport remain native. Closing PiP or using
**Stop camera** releases the camera without ending the call.

The heartbeat's camera readiness describes inference. Media authorization
is independent. On speech wake the first validated transcript or provider
resume establishes readiness. After a pause only a resume can restore it.
Each pause increments a counter so a wake between heartbeats cannot
preserve a previous Share. A fresh Share can start before speech or during standby.
Camera changes also carry a per-call revision. A higher Stop supersedes an
outstanding Share. Camera requests cannot renew a lease.

Bridge v33 accepts `keepSharingWithScreenOff: true` only alongside
`video: true` on a new Android call. The call keeps that choice until hangup.
On Share the visible panel requests camera foreground service access.
In full screen or PiP, only a confirmed share with that access can survive
screen sleep. The renderer skips preview frames until the same activity is
visible again. The sender retains its normal permission, lease, standby and
Stop checks.
The call notification offers a generation-bound Stop camera action.
Stopping video releases the camera service type and waking never opens a lens.

Before any frame, the server checks the local call owner, enables the
speech guard and authorizes the sender. During active inference, Share
also waits for acknowledgement of a silent camera instruction. When
asleep the server defers only the instruction. On wake it synchronizes
the current state. Failure to confirm a deferred Share increments the
counter to revoke that sender. Receipts cannot establish which frame the
model sees. Stop revokes forwarding locally before
waiting for resource cleanup. If the provider does not acknowledge the
camera-off update, the server retries once on the next active heartbeat.
It sends a deferred update on wake only if the camera state is still pending.
The existing server sideband discards image events. Keep the provider data
channel event allowlists empty. Frame handling stays on the native media path.

Both thread reply modes check handoffs received from the first Share request
through hangup. The caller must be speaking or have finished within 1.5
seconds of the handoff, with no intervening assistant speech, even a brief
answer. The check is independent of speech grouping. A valid transcript
handoff retains the caller's selected range, including earlier speech in
All mode. A delegation event supplies an offset without its trigger. An
unrelated recent utterance can still qualify. The two transcript modes send caller
speech only. No thread receives camera frames.

Client protocol 219 and migration 206 add **Conversational tone** to the
principal's application preferences. The server snapshots it at reservation
for GPT and default thread calls. **Direct** preserves the original prompt.
**Warm** and **Upbeat** add speaking guidance to `session.instructions` at
creation. The same guidance applies to spoken results and updates. Tone
leaves the brevity instruction, delegation rules, tool configuration and
thread text unchanged.

Client protocol 216 adds **Call voice** to the principal's application
preferences. Migration 204 preserves Marin for existing accounts. Both
destinations snapshot the built-in voice at reservation and send it as
`session.audio.output.voice` only at
[Live session creation](https://developers.openai.com/api/reference/resources/live/methods/create).
The native bridge and device speech synthesis settings are unchanged.

Client protocol 215 adds **Speech eagerness** to the principal's application
preferences. The server snapshots it at call reservation for both destinations
and sends `session.speech_eagerness` (`low`, `medium` by default, or `high`)
when creating the `gpt-live-1.2` session. Changes apply to new calls.
This sets provider reply timing. It leaves the handoff acknowledgment delay
and Sedes transcript selection rules in effect.

The server reads the authenticated principal's **Speech sent to thread**
preference when reserving a Realtime call. Client protocol 200 carries it on
the revisioned application preferences API. **Latest utterance** starts a
new group after a gap over one second or an intervening assistant turn.
The final group must end within 1.5 seconds before the delegation offset or
continue through it. These limits apply at every eagerness level.
**All speech since last delegation** selects new user fragments by the
delegation's audio offset and
includes a fragment crossing its end once. It can also include a continuation
that starts within one second of both the delegation and the collected speech.
The mode retains up to 8,000 UTF-16 code units of transcript and accepts up to
4,000 units in one request. Both selections wait briefly for transcripts.
An overlap with a closed speech range or a second delegation can make the
all-speech request incomplete, prompting the caller to repeat it. For two
seconds after a declined handoff, the server closes its late continuations
with the declined speech range.

Client protocol 218 and migration 205 add **Intelligent delegation** without
changing either transcript option or the default. The server snapshots the
principal's GPT model and reasoning effort at reservation. It starts a
[Responses delegation session](https://developers.openai.com/api/docs/guides/live-delegation?delegation-mode=responses)
with one strict function, `send_to_thread`. The model can ask a question
without invoking it. Shared video can supply sampled frames to the relay.
The only function argument is a nonblank message of up to 4,000 UTF-16
code units. All authority, including the destination, stays with Sedes.

The server correlates the original delegation and nested response IDs,
collects completed function items and waits for a successful response.
Each delegation can submit once. The server retains transcript timing and
requires recent, unanswered caller speech at the original delegation offset
on audio and video calls. A delayed response cannot extend the two-second
transcript window. Standby revokes proposals still being evaluated by
the relay. A request already handed to the thread can finish admission.
The thread mutation path still checks late speech evidence and call
ownership. Accepted work keeps its normal completion and delivery semantics.
Tool results report the pending handoff or a refusal. The server queues
these results during standby, continues one response at a time and declines
repeat proposals. It ends a repeated tool loop after two continuations.
Thread admissions and spoken results arrive separately via session-wide
thinking and commentary with `delegation_id: null`.

Client protocol 201 adds **Disconnect after inactivity** to the same
principal-scoped preferences API. The server snapshots the setting at call
start, then starts its inactivity deadline on the first connected heartbeat.
New nonblank input or output transcript deltas advance the deadline. An
outstanding relay proposal or an admitted request awaiting its reply at
expiry earns one two-minute grace period for that interval. After the server
sends the reply to GPT-Live, the next fresh user or assistant transcript
clears its eligibility. Inactivity
closes the provider session through the usual call teardown and releases the
reservation after cleanup. For one minute the owning client can confirm
inactivity in the idempotent End response, even after the reservation is gone.
Native voice bridge v23 exposes the confirmed result to the Voice bar. Android
stops local media before resolving the cue decision. If the hangup cue can
play, it keeps the call route and audio focus for up to two seconds while
awaiting the End response. Otherwise it releases both as soon as media stops.
The result updates the Voice bar even when the cue is silent.

Client protocol 203 adds **Spoken replies** to the principal-scoped application
preferences. The server snapshots the mode at call reservation. **Automatic
replies** defaults to one outstanding delegation and sends the final reply
from its consuming turn. **Agent tool replies** requires both voice reply
tools on the default thread and lets that agent submit independent speech
results during the call. The matcher assigns fragments to successive handoffs
using their audio offsets and keeps fragments that straddle an offset together.
A close continuation can extend the first request after a wait of up to two
seconds for a second handoff. Ongoing speech at that deadline prompts a repeat
and leaves the post-offset audio available for a nearby handoff. A later,
separate repeat starts after that declined speech. The connected heartbeat
checks that the required tools are available.
The setting uses the same server API in Android and Electron.

Client protocol 204 adds the principal's **Acknowledge handoffs** setting.
Sedes snapshots it at call reservation for **Agent tool replies**. With it
enabled, `acknowledgement_delay_ms: 0` asks GPT-Live for its built-in spoken
acknowledgment at delegation time. When disabled, Sedes configures 800 ms
and sends an empty `session.thinking.append` at delegation to suppress that
acknowledgment. Admission receipts use `session.thinking.append` in both
cases. Appending thinking or commentary can cancel a pending provider
acknowledgment. Sedes sends delivery problems for speech and the reply tool
supplies the eventual answer.

Client protocol 205 adds **Answer casual questions in the call** to the
principal-scoped application preferences. Sedes snapshots it at call
reservation and chooses the delegation instruction when creating the
GPT-Live session. With the setting off, it uses the existing prompt for the
selected reply mode. With it on, GPT-Live can handle casual conversation
directly and delegates requests that need the default
thread. In both cases, **Spoken replies** determines how Sedes returns the
thread's answer, and **Speech sent to thread** controls which speech is sent.

Native voice bridge v25 adds `speech.dictationEnvironment`. Android stores
the preset and revision in a separate encrypted device preference. The
`setDictationEnvironment` command checks the connection generation and
environment revision. Electron reports null and rejects the command.
Android freezes the preset at arming for endpointing, segmentation and
diagnostics. On retry, Android can use the current device preset to split
the unsealed tail of a saved dictation. This lets the user correct a poor
noise setting before retrying. The recording has already ended, so changing
the preset can move segment boundaries but cannot cut off the microphone
or discard recorded samples. Sealed ranges and the saved recognition
timeouts stay fixed. The encrypted recording format stays unchanged.

Client protocol 206 and native voice bridge v24 carry the selected call target.
Thread targets include the selected thread ID and retain thread authorization
for all three modes. The native snapshot includes the title for a thread
target. A GPT call uses OpenAI-hosted Responses delegation and web search with
the principal's saved **GPT call model**. The server reads that setting at call
reservation. Both targets use the same media, lease, and standby behavior.
If the provider rejects the Responses configuration, the server records the
reason for the owning client's heartbeat or End request. The idempotent End
response also carries the inactivity reason. This lets either client show the
right status if local media disconnects before the next heartbeat.

Client protocol 207 adds **GPT call reasoning effort** to the revisioned
application preferences. The server captures it with the model when it
reserves a GPT call or a thread call with Intelligent delegation. An
explicit choice is sent as
`delegation.responses.reasoning.effort`. **Model default** omits the field.

The opt-in [Send voice update](agent-tools.md#realtime-voice-updates) tool
uses the default-thread call's existing sideband and media. The server sends
the labeled notice text in `session.thinking.append`. After its matched receipt,
the server rechecks call readiness and sends `session.instructions.append` with
an application-owned instruction to relay that label in the model's own words.
Both commands use `delegation_id: null` and distinct event IDs. The matching
`client_event_id` and receipt type identify each step. Both steps share a
five-second deadline, and the instruction's receipt completes the tool.
The notice needs a connected call and active inference. The server recognizes
the initial wake from a resume event or a valid transcript and requires a
resume event after an explicit pause, even if a transcript has already
returned the Voice bar to **Call active**. Any fresh notice output transcript
counts as call activity through the ordinary inactivity timer. Appending the
notice and receiving the receipts leave the inactivity deadline in place. A
command rejection is scoped to its notice. Provider errors unrelated to
notices follow the call's regular error handling.

The Android `NativeVoice` Capacitor plugin exposes settings, snapshots, and
actions. `NativeVoiceRuntime` owns the state machine on one handler thread.
Android settings v15 and Electron preferences v6 store `announceEvents` and `readAloud` (none, messages, summaries) as device playback preferences. The upgrade maps Announcements to on/none, Messages to off/messages, and Both to on/messages. Queued items rebuild from their original envelope after a setting change.

In Input mode, a silent completion can request Auto-listen only for the visible
foreground thread on that device. Android requires a resumed activity and
Electron requires a visible, focused window. Both runtimes check the notification target
against the displayed thread independently of the default target and composer
availability. Leaving the thread retires queued requests and cancels preparation
before capture starts. Active recordings, Hands-free sessions and explicit
replays keep their own lifecycles.

Native voice bridge v20 removes the device-local recipient reply exception.
Server-owned playback overrides are scoped to the principal and thread.
The server includes the resolved `playbackOverride` in the automatic voice
envelope. It publishes `thread_playback_changed` after committing an override
change, including the initial override on a delegated draft.

A full-reply override supplies final and unclassified completion text independently of the script’s selected response phases. Device audio mode, origin and thread filters, pause, quiet recipient policy and source freshness still apply. Threads with overrides use completed notification bodies for reply playback. Published summaries use their source thread and input revision. A manual result updates the view quietly.

The native snapshot includes the device preference `speech.earlyReplyPlayback`
and its independent `speech.earlyReplyRevision`. The setter checks the expected
connection generation and preference revision. An open early reply that has
caught up to its writer exposes `waiting_for_reply_text`. This phase retains
the reply's playback controls. Android keeps its foreground service's partial
wake lock while waiting so the runtime can release the queue while the screen
is off. A pending approval or blocking input shortens that wait to two seconds.
Otherwise the runtime releases the reply after sixty seconds without an
eligible span. Audio focus follows its usual post-drain grace period, and
automatic listening requires an eligible terminal notification.
The snapshot also includes `speech.audioQuality`, its independent
`audioQualityRevision`, per-model picker `audioInputFormats`, and
`active.recording` (ID, Keep listening and
Reconnecting), native-authoritative `canSetKeepListening`/`canSend` actions, the
Keep listening blocked reason, and an independent `recordingRecovery` item.
Recovery exposes identity, revision, target, stage, incomplete/unrecognized
flags, eligible actions, and optional admission identity; it carries no PCM or
transcript. It remains visible when Off and across restart. Commands use the
expected connection generation plus recording ID and, for recovery, expected
recovery revision. Retarget takes the recording ID; `stopPlayback`,
`stopCurrentInteraction`, `skipCurrentPlayback` (Next), and
`recordDuringPlayback` take the interaction ID. The required
`canRecordDuringPlayback` action combines speech-phase and local recording
readiness. The strict bridge accepts only this version. The snapshot also includes
`cleanSpeechText` and registered `clientConnectionToken` alongside `originClientId`.
The `inputDevice` preference is a nullable type/address/name identity rather than
an Android connection-local device ID. The device-owned `pinDefaultVoiceThread`
setting defaults to false; its selected default thread is scoped to the exact
Sedes profile, origin, and authenticated identity.
Pinning supplies the initial in-app target from the saved default without
falling back to another thread. The nullable native `nextRecordingTarget`
contains a thread ID/title chosen through generation-fenced
`setNextRecordingTarget`. This transient state is independent of navigation and
saved settings. Explicit start arguments take priority, then this pending
choice, then the pin/retained/foreground/default policy. In-app, headset, and
notification starts share this policy and consume the pending choice when the
interaction is admitted, before asynchronous target validation. The idle
notification label and open action use the same resolver. An unpinned retained
target works without a saved default; a missing
pinned default cannot fall back to another thread. Local readiness rejection
preserves the pending choice; Off and
connection changes clear it. The setter rejects an active interaction or Off.
Automatic notification replies preserve it and retain their own targets.
The in-app card and all manual starts keep the last voice destination after
playback completes or recording ends, including Cancel, even when another thread
is visible. Ordinary playback Stop releases that destination. The idle target
shortcut releases that destination so the visible thread can supply the next
target. An actual idle route change selects the newly viewed thread; repeated foreground updates, title
changes, and resuming on the same route preserve continuity. Native remembers the
last viewed route across foreground hiding. Idle publication remembers the visible
destination only when no retained destination or pending choice exists, including
after retention release or idle unpinning, so background starts keep that
destination.
The WebView follows a new route immediately while native still reports a different
visible foreground thread; same-route and hidden foreground snapshots preserve
voice continuity. Explicit pending choices and pinning still take
priority for the initial destination. Only Hands-free follows
foreground thread changes during an active recording. When retention matches the visible thread, the card treats it as the
ordinary visible destination and hides the redundant target shortcut. An
unavailable visible destination opens the chooser; a distinct retained
destination never falls back to the visible or saved default. The extra
pre/post-cue authority checks apply when
retention determines the target, or when a background start adds an announcement.

`retainedVoiceTarget` is nullable session state containing a thread ID, a bounded
nullable title, and a revision. Every new interaction advances its revision,
including another interaction for the same thread. Playback retains the spoken
thread; accepted follow-up validation replaces it with the actual recording
destination. Silent automatic follow-ups preserve the previous destination until
their validation is accepted. Manual and recovery activations retain their
destination, and successful retargets update it after durable acknowledgement.
Current input-context titles refresh this metadata independently of announcements. Pure
threadless notices preserve the previous ID/title while advancing the revision.
Completion, recording cancellation, headset Stop, and a drained queue preserve
retention in both foreground and background. During ordinary playback,
Stop in the app or notification releases it. Idle navigation to a different
thread replaces it. Off,
disconnect or connection-identity changes, session teardown, service detach, and
pinning clear it. Pinning suppresses retention; unpinning during an interaction
seeds its spoken thread or accepted recording destination. Nothing is persisted to settings,
the default-thread selection, or the input journal.

Idle `releaseRetainedVoiceTarget` takes the expected connection generation and
`expectedRetainedRevision`. Native `canReleaseRetainedTarget` is independent of
capture readiness; unavailable targets remain releasable. A stale revision or
an active interaction makes release a no-op, preserving queued work, settings,
and the explicit pending app selection. An idle headset Next or notification Next
performs the same release. When a thread is visible, idle publication remembers
that thread after release; without one, retention stays clear.
The notification exposes Next only while displaying
the retained destination when it differs from the visible thread and no explicit
choice overrides it. `idleTargetRevision` also advances on default/pin edits,
pending choices, idle foreground changes, and session teardown.
Notification identities and extras, and headset dispatch,
capture both revisions alongside generation and interaction/recording IDs, so an
old idle Start or Next cannot act on a later idle session, even after an
idle/active/idle or same-target transition. Manual/headset starts whose destination
comes from retention use fresh manual-input eligibility and activity-token validation
before and after the cue, even with announcements off. They fail on that exact
unavailable target without selecting a fallback, and preserve ordinary capture
and deferred-admission behavior while client controls reconnect.
During ordinary playback, Record cancels the current speech and reserves a new manual
recording for the spoken source thread or the explicit Android interruption
target before queued work can drain. It clears deferred client switch actions
and consumes the pending in-app choice. It requires
`manualListenStatus` to be `ready`, then rechecks that status and the fresh activity
token after the cue. An unavailable target ends this start without fallback.
This explicit request is independent of Auto-listen and notification policy;
it preserves queued speech. Next ends current speech and its optional follow-up,
while preserving deferred agent switch/listen actions as distinct pending work.
It signals normal reply drain, including when the skipped item was a mid-turn
progress notice. A Next captured during speech still discards that interaction's
unsent follow-up if validation, cues, recording preparation, or capture begins
before the command arrives, including a held default. It cannot cancel a new
manual Record interaction or undo an admitted input. The card offers Next
during ordinary playback and enables the idle target shortcut only when retention
determines the displayed target. Notification and headset playback Next, and
notification `stop_playback`, require the null recording ID captured before recording starts.
This lets a delayed playback action cancel its own unsent follow-up without
affecting a new manual recording or admitted input. A fresh headset Next
carrying the current recording ID leaves capture unchanged; recording commands
retain exact recording-ID equality.
These bridge commands reject stale
connection generations or interaction IDs. During ordinary playback the
expanded notification offers Record, Next and Stop. Headset Play/Pause
invokes Record if Auto-listen is on and recording is available. Otherwise
it invokes Next. During [Hands-free](#hands-free) playback, the notification
offers Listen now and Stop. Headset Play/Pause or Next invokes Listen now.
Dedicated headset Next also releases an idle retained target and leaves an
active recording unchanged.

During ordinary playback, Stop in the app or notification uses `stopPlayback`.
It cancels current playback and its unsent follow-up, clears queued automatic speech and
manual replays, clears pending client voice actions, and releases the retained
voice destination before returning to idle. This applies with an empty or
populated queue. It preserves the explicit pending app selection, pinning, and
saved default; the ordinary idle resolver uses that selection, then the pinned
default, then the visible foreground thread or saved default/chooser. Idle
publication may retain the resulting visible destination for later background
starts. Stop does not record, navigate, disable voice, or discard a separately
saved dictation. New work can play afterward.
Headset Play/Pause on a current Keep listening recording uses `sendRecording`:
capture stops, all outstanding transcription finishes, and one nonblank transcript
is submitted. Play/Pause cancels preparation consistently before and after the
default-held journal acknowledgement. Repeated presses during any Send are
idempotent, including ordinary or released recordings sent through the app or
notification. A pending Keep listening or retarget mutation makes Play/Pause a
no-op, preserving capture until
the mutation resolves. The current acknowledged Keep listening flag selects this
behavior; durable adoption alone does not. An empty explicit Send ends normally
without a failure cue, re-arming, or submitting input, then drains queued playback.
Recording Cancel and dedicated headset Stop retain `stopCurrentInteraction`
semantics: discard unsent capture, including adopted Keep listening recordings,
preserve voice retention, then drain queued playback or return to idle.
Cancelling capture from the headset does not itself report a recording failure
or leave saved-dictation recovery.
Ordinary recording Play/Pause also cancels and discards. The normal headset
Play/Pause and dedicated Next mappings do not clear the queue.
The device preference `announceRecordingThread` defaults to false. A new
recording start validates the exact target's normalized input context and projects
its required canonical `threadTitle` (a string up to 4,096 UTF-16 units, including
blank) into native nullable, trimmed, 512-unit target metadata without splitting
a surrogate pair. It never substitutes the spoken source thread for a different
automatic recognition destination. When enabled, a new idle headset or
notification start enters a separate `announcing` phase. Explicit agent-directed
listening also announces when its request is voice-only or has lost its original
foreground navigation context. Foreground agent requests remain silent. A separate
start after speech ends announces again, without a recency timer. In-app manual
starts, `recordDuringPlayback`, and automatic follow-ups skip the announcement.
The phase
speaks “Replying to {title}.” before the existing recognition start cue and capture
sequence. Blank titles use “Untitled thread”; spoken titles compact whitespace
and controls and are limited to 160 Unicode code points with an ellipsis.

The announcement has its own request ID, shares the normal TTS transport and audio
owner, and waits for physical audio drain. Its total synthesis/drain deadline is
60 seconds. Failure, empty audio, Stop, Off, disconnect, provider changes,
permanent focus loss or a pause longer than ten seconds end preparation
without microphone capture. Dedicated headset Next
can cancel this phase, including a manual start. A Next captured during a manual
announcement still cancels that same unsent interaction if delivered after the
cue, recording preparation, or capture begins; a fresh key carrying a recording
ID remains a no-op. The UI offers Cancel during announcement, not Record or Next.
All late speech/drain callbacks are fenced by interaction and request identity.
Manual starts that add this asynchronous phase also revalidate fresh manual-input
authority after the cue. This target revalidation is independent of client-control
registration: ordinary manual/headset and automatic recording can still capture
while client controls reconnect, with their durable input waiting for registration
before submission. Explicit Record during playback, replay, and client-initiated
starts retain their existing client-readiness checks. Announcements happen once
per user-level start, never for internal empty-transcript retries, recognition
segments, reconnects, adoption, retargeting, or saved-audio retries. Changing the
preference affects future starts without cancelling an active recording. Titles
remain display metadata and do not contribute to activity-token authority.

`NativeVoiceRuntimeService` supplies Android foreground execution and controls;
it does not run a WebView. `NativeSpeechTransport` connects directly to OpenAI
or the OpenAI-Compatible Speech Server. `NativeVoiceHttp` owns authenticated
Sedes requests and live SSE.

The native owner restores a saved active mode when authenticated connection
bootstrap completes while the app is visible, or when the activity becomes
visible after bootstrap. It requires existing microphone permission and a
configured speech provider and credential; startup does not request permission
or capture audio.
Cached settings can appear before bootstrap finishes. Resume remains unavailable
until then; mode edits are saved and start the selected mode after bootstrap.
One pending service start is allowed at a time. Each launch carries its own
identity and connection generation, with visibility rechecked before starting
the foreground service. Off and disconnect invalidate pending launches; stale
service callbacks cannot attach to a newer start. A rejected launch or a
15-second service-attachment timeout leaves
**Resume voice** available without retrying on duplicate visibility callbacks.

`MainActivity` resume, pause, and stop callbacks are the activity visibility
source. A microphone permission result, which Android delivers before resume,
also marks a started activity visible, so the first enable after a permission
prompt starts voice. A session start always enters the foreground before
checking whether the launch is stale, then stops if it is.
With permissions already granted, an explicit enable or Resume rechecks the
current activity on the main thread before dispatch. Only a resumed, nonfinishing
activity is visible; paused, stopped, and destroyed activities clear the cached
visibility gate. A stale connection generation is rejected before this check.
The client resends its current foreground thread and composer mode after settings
writes and readiness changes, including Resume without a document visibility
event. Foreground replies change neither trigger, so a paused activity cannot
cause a retry loop.

Android generates recognition cues locally. The active item owns each cue
until it drains, fails, or times out. Unique cue IDs fence late callbacks.
If the success cue fails, the recognized input still proceeds once.
No cue audio or metadata is submitted to the agent.

When ordinary capture ends automatically after locally detected speech, a
blank whole-recording result discards the recording and silently retries
on the same active item. Android retries once outside Hands-free. In Hands-free
each blank result can retry, with the last capture ID fencing audio focus.
Only the original microphone request can continue
an already handled source turn. A separate notification cannot reuse it, and
a later client control can revoke it. The retry opens a fresh recognition
session and checks input authority before reopening the microphone. Automatic
follow-ups still require the original activity token. A manual retry requires
a writable target and no newer input on the same thread, so an agent finishing
its turn alone does not cancel dictation.

Android releases the previous recorder before finalization, so speech during
this interval is unavailable. Only the capture-start callback sets the
listening state. Outside Hands-free a second blank ends with failure feedback. A no-speech
timeout cancels ordinary capture without commit or retry.

Electron restarts Hands-free after every successful empty result from an
automatic speech endpoint. Each retry checks the input revision again or
validates the newly selected destination. It skips the start cue. An explicit
Send, a stop command, a timeout or a provider error never triggers this retry.

See [Android voice](../operator/clients/voice.md) for setup, defaults, controls,
and the isolated `test:voice` lane. Backend authors must also follow the
[integration rules](backend-integration-contract-rules.md).

## Ownership and boundaries

Notification configuration, silence, deduplication, direct-input receipts,
queued inputs, and initiating client origins are tenant/principal scoped in
SQLite. Scope comes from normal authenticated request admission. The currently
single-user identity provider does not make these records installation-global.

General Android voice preferences belong to the device. `NativeVoicePreferences`
stores them in one atomic encrypted record under `native-voice-device/`, with
default-thread selections partitioned by profile ID, exact normalized server
origin, and authenticated navigation namespace. A single revision covers both
parts, so a settings mutation changes its device and connection fields atomically.
Only the exact authenticated binding's thread selection enters the runtime
snapshot. Switching connections changes that selection without resetting ordinary
preferences.

The device-wide `onlyVoiceThread` preference remains enabled across connections.
If the active binding has no default thread, automatic voice remains filtered
out, and the idle card, quick sheet, and Voice settings show the missing-thread
condition instead of reporting automatic voice ready. Manual recording remains
independently available.

Input journals and advisory speech catalogs retain their binding under
`native-voice/<SHA-256 of profile ID>/<SHA-256 of binding>/`. An Android Keystore
AES-GCM key protects atomic records in the app's backup-excluded directory;
record type and binding are authenticated associated data. Removing a profile
prunes its default-thread selections and deletes its input journals and catalogs
for every binding of that profile. Both cleanup steps are attempted even when
one fails; a device-preferences storage failure cannot prevent journal deletion.
General preferences and other profiles'
selections survive. The input journal holds at most 64 entries and 8 MiB.

A server registration supplies the shared native/WebView client ID. Paired
registrations use the authenticated management-client ID; authentication-off
registrations receive temporary server IDs. Browser and Electron windows use
the same registration API. Native generates a separate `voiceStreamId` UUID
for each notification connection; it identifies that delivery stream, not a
client or principal.
An in-memory server resume secret preserves the ID across reconnects within
five minutes. Each successful reconnect refreshes the session and resumes enabled
voice/recovery work; a temporary control-channel outage clears deferred actions
without replacing a healthy notification stream or cancelling active capture
or playback. The stream keeps its policy and existing turn audience across
control retries; it reconnects only after its own connection is lost.
Replaced paired windows stop reclaiming the connection automatically and expose
an explicit reconnect action.
Reattaching the WebView preserves the native binding during a control outage.
Inputs prepared in that live process wait for registration before transmission;
an explicit `client_registration_required` response also proves no admission
and permits retry after reconnect. Other uncertain outcomes remain read-only
recovery until the user requests Resume. Capacity failures are retryable
unavailability, distinct from connection replacement.
`X-Sedes-Client` carries an opaque connection token, checked against authenticated
scope and paired identity before the server stamps input attribution. The token
is a connection fence, not a replacement for authentication. Native and browser
registration remain live while voice is Off. Old advisory origins retained in
historical inputs do not become live client authority.

Agent `client.switch_thread` requests share the existing turn-settlement and
reply-drain queue. An explicit `listen: true` waits behind unrelated active
playback, then starts one recognition on the exact requested thread using fresh
manual-input readiness before the start cue, after the cue, and at recognition
ready before microphone capture. It works independently of Auto-listen and
requires an already ready native voice session. Normal recording preferences,
including the Auto-send after silence preference, remain in effect; no background service
start is attempted.
When the destination is valid, a foreground request can still navigate if
recording is blocked. Manual supersession and the background navigation fence
continue to apply.
Accepting that explicit listen reserves the next automatic-listening slot even
while its source turn is still running. Existing playback can drain, but an
automatic notice does not start recognition ahead of the accepted request.

A request accepted in the background, or one that becomes backgrounded while
pending, permanently becomes voice-only. Returning to the foreground cannot
restore navigation. That request never queues `openThread` or changes the
default or pending in-app target; `listen: false` is a no-op. Visibility changes
alone do not cancel an explicit listen. Manual supersession, Off, expiry, and
control-connection loss still do. Notification-stream loss releases any wait
for an undelivered reply, and ordinary filtered or dropped notifications release
their playback barrier. A reply superseded by newer input discards the source
turn's deferred actions before draining it.
Agent `replay_turn` commands bypass that queue; see
[Turn reply replay](#turn-reply-replay).

The device preferences envelope has format version 1 and carries the strict
settings `RECORD_VERSION` 15. Versions 9 through 14 upgrade with automatic
call routing and 100% Realtime gain. Versions 9 through 13 upgrade with Interrupt by
voice disabled. Versions 9 through 12 also start with the first update wait
disabled. Earlier records reset to defaults, including
scoped default-thread selections. Separately stored device speech credentials
and version-2 dictation manifests remain readable. Restore the speech endpoint
and model settings before retrying saved audio when the provider requires them.
Earlier per-binding settings and profile-bound speech credentials are not imported;
native initialization deletes the obsolete `speech-credentials/` tree without
decoding its records. A
record that exists but cannot be authenticated, decoded, or validated is moved
aside as `<name>.corrupt` and replaced with defaults. Native reports
`voice_settings_reset` or `voice_journal_reset`. Only a
failed authentication tag, bad framing, malformed JSON, or failed validation
counts as corruption. Any other keystore failure is retried once and then
reported as `voice_storage_unavailable`, keeping the record.
Atomic reads restore interrupted-write backups before deciding a record is
absent. Permission and other filesystem read failures preserve both voice
records and credentials; they never initialize an empty replacement record.

Native reads the existing Sedes credential vault directly. Plugin methods never
take a Sedes bearer token. Authenticated GETs and mutations preserve the normal
endpoint and CSRF rules. Speech requests use a separate client and a dedicated
speech credential; neither client follows redirects.

`SpeechCredentialStore` binds each speech credential to the provider and
normalized API endpoint, with a separate purpose and Keystore
alias from Sedes authentication. AES-GCM ciphertext lives in backup-excluded
native storage. A native masked dialog saves, tests, or removes the credential;
the WebView sees only whether one is configured. Native checks connection and
settings revisions again after the dialog and before a mutation. Changing the
provider or endpoint cannot reuse another destination's credential. Ciphertext
lives under `device-speech-credentials/`. Removing a Sedes profile does not remove
device speech credentials; the native credential dialog removes a selected key.
Every mutating bridge command carries the caller's `expectedConnectionGeneration`;
native validates it on its owner thread, including after permission prompts.
A delayed command from an earlier profile cannot mutate the newly active one,
even if both profiles have the same settings revision. Commands validate every
argument before changing state.

A failed `setConnection` reports `authentication_required` only for a 401 or an
unauthenticated status response. Network failure, a 5xx response, or a
malformed reply reports `connection_unavailable`. An unreadable credential
reports `credential_storage_unavailable`, and unreadable voice storage reports
`voice_storage_unavailable`. Credential writes and removals first disconnect
the matching voice binding on a best-effort basis; the credential operation
proceeds even if that disconnect fails or times out.

## Transient notifications

Notification payload schema 5 includes distinct `turn.progress` and
`turn.partial` events. Each event's delivery
has independent `script` and `voice` actions. `NotificationService` consumes one
scoped event identity, checks that notifications are enabled and unsilenced,
and fixes the voice recipients at emission. It builds the payload, copies
assistant result text, and captures voice context only when at least one
channel can deliver. Script and voice then dispatch independently. Voice does
not wait for script execution or share its pending capacity.

Voice context capture and the strict voice-frame parse are voice-only. A
failure there skips voice and never blocks the script. `ThreadActivityService`
context capture never throws; a failure degrades to an announcement without
an origin or recognition target. A `turn.progress` or `turn.partial` payload over the 64 KiB
payload limit keeps a shortened `progress.text` with byte-limit truncation
metadata. It is dropped only if its metadata alone exceeds the limit.

`GET /api/application/events` carries the ordinary notification frames:

- `notification_policy`: `{ generation, settings }`.
- `notification`: `{ payload, sourceEventId, voice, generation, origin?,
  recognitionTarget?, subjectId?, userInputRevision? }`. `userInputRevision` is
  required for every `turn.*` event and forbidden for other events. A turn's
  recognition target, when present, must name the payload's source thread.

Native identifies each notification connection with a fresh `voiceStreamId`
UUID query parameter. The stream uses ordinary application-SSE principal
authentication and is independent of client-control registration. It does not
require `X-Sedes-Client`. The server admits at most 128 identified voice streams
per principal and rejects excess subscriptions before sending response headers.
Ordinary inventory streams omit the parameter and keep their existing behavior.

With client protocol 184, the voice reservation declares its early playback
interest using the paired `earlyReply=on|off` and `earlyRevision` query parameters.
After policy, `voice_early_session` gives the device a reservation token.
Authenticated `PUT /api/application/voice-streams/:voiceStreamId/early-reply`
updates that reservation in place. An interest change takes effect against the
current stream. Each new connection receives a fresh token.

Client protocol 185 adds a principal- and thread-scoped park revision to
`turn.progress` voice notifications and their early `begin` frames. Scheduling Park or Settle on a running turn leaves speech unchanged.
Only the transition to Parked increments the revision and sends `progress_parked` to native subscribers.
Devices immediately skip older automatic progress from that thread. Before
speaking progress, including its preamble, devices require an input context
with `progressMuted: false` and a matching `progressParkRevision`. This check
covers queued items that outlive a disconnected device's Park and Unpark.
The server captures the park revision when the provider introduces a new
assistant item with a live start or completion, and checks it at ordinary
delivery. For a late update without an observed opening, including an item
loaded from history, the accepted root submission can prove the whole turn
began in the current unparked revision. A Steer cannot supply that proof.
After a Park, an item with neither form of evidence stays silent. The script
channel still receives eligible progress events.

A continuously observed Codex commentary item captures subscribers eligible for
`turn.progress`. A final item captures subscribers eligible for
`turn.completed` with final response text selected. The server scans plain
prose into contiguous UTF-16 ranges and sends `voice_early_reply` frames
(`begin`, `append`, `yield`, and `cancel`) to those reservations. The required
`event` on `begin` identifies the matching notification. Each commentary
message uses the ordinary progress ID for its thread, turn, and item. The final
answer uses the turn outcome ID. Devices match that notification to the
existing queue item, then play any remaining text. A revised prefix can
require reading the corrected text again.

A `begin` carries the first eligible segment of a classified live item. Once
that message reaches the front of the queue and passes the device's input
freshness check, **Announce events** with **Read aloud → Messages** can start the type and thread title preamble. Word
counts apply only to message text. The device groups unscheduled whole sentences
when starting or prefetching a request. Responsive requires
six words and Balanced fifteen. Natural requires fifteen words plus a paragraph
end or a sentence ending at or beyond word sixty of its paragraph. Every mode
takes the furthest qualifying ending already available, up to the device and
provider request limits. Larger qualified groups can span physical requests.
On a confirmed item close, the server validates the completed text and sends
the remaining plain prose before yielding with `item_done`. This yield means
the recipient has the complete speakable source and can group all unscheduled
words, even a one-word reply. A `markup`, `limit`, `stall`, or
`observation_ended` yield ends early delivery with only a prefix available.
The device holds a group below its word minimum until the matching notification
supplies the remaining text. A device can play buffered audio that matches
the completed notification after it rechecks input freshness. Only fully
drained audio advances the spoken prefix.

Skipping retires the whole message. Newer input, stream loss, policy changes,
and deadlines retire live playback independently of ordinary notification
delivery. Scripts, microphone activation, and deferred controls follow their
existing notification rules. Progress is speak-only.

The server records only the UUIDs of captured native streams that actually
received a notification; it retains no client-control token or subscriber
sequence in the publication result. A `turn_settled` command requires
`replyEventId` and `replyStreamIds`, listing every successful native delivery
within that principal. No native delivery, and browser-only recipients, use
null and an empty array.

Native keeps the event ID to await any matching locally queued or playing item,
including an item received on an older stream. Otherwise it waits for an
undelivered reply only if `replyStreamIds` contains its current `voiceStreamId`.
Another stream's delivery cannot create that wait. A retired notification
stream releases its undelivered playback barriers. The control connection
separately owns the lifetime of deferred commands.

A failed, interrupted, or superseded source turn produces an internal
`turn_cancelled` command naming the original accepted command ID. Browser and
native clients remove that exact pending action. Native then releases its
listening reservation and drains the queue, so the action cannot block voice
until the turn-completion deadline expires.
Timed-out or aborted deferred requests also retain bounded cancellation
records: at most 128 retired command IDs per client for five minutes. A late accepted
acknowledgement triggers `turn_cancelled` for that exact ID, retiring any orphan
client action created after the original request ended.

These frames have no SSE `id`, replay entry, projection fold, or inventory
checkpoint. Policy is subscribed and delivered before voice. If policy cannot
be read at subscription, that stream carries inventory without a transient
lane and the failure is reported. Inventory snapshot replacement cannot erase
pending transient frames. Transient frames share the connection's bounded
backpressure: overflow during the handshake or behind a live drain closes the
whole stream instead of building an unbounded queue, and the client reconnects.
Disconnecting loses notifications by design. The stream writes a heartbeat
comment every 20 seconds.

Every policy change, including silencing, increments the principal's persisted
dispatch generation. Each server start also increments the generation of every
stored settings row, so a previous process's policy cannot authorize a new
native interaction. A principal with no stored settings row reports generation
0 across restarts. Its default settings have notifications disabled, and the
first save or silence change creates the row and advances the generation.

Native treats a closed stream as unknown policy. It clears queued notices,
cancels automatic work whose recognition has not finalized, forgets the last
policy generation, and waits for new policy on reconnect. It never requests
missed notifications. An invalid native notification or policy frame ends that
stream and releases its undelivered playback barriers rather than leaving the
connection waiting for an event it discarded. The server ends its inventory
handshake with an
`application-live` frame, after any transient frames queued during the
handshake. If no valid policy has arrived 2 seconds after that frame, native
treats the stream as failed and reports `notification_policy_unavailable`. A
slow handshake or a silent connection is left to the 50-second read timeout, so
a half-open connection fails instead of blocking. Reconnects back off from
2 seconds, doubling to 60, and reset when policy arrives. Persistent stream
rejection or missing policy is reported once per failure streak. A policy change
likewise clears queued notices and cancels automatic work whose recognition has
not finalized. A finalized transcript, including one whose completion cue is
still playing, and input that is submitting or admitted continue. An explicit
or explicitly retargeted recording remains independent. Normal inventory
clients simply ignore these named frames.

Native measures a notification payload as the UTF-8 size of ECMAScript
`JSON.stringify` output, the server's measure, and accepts up to 65,536 bytes.

Snapshot readiness reports `notificationsConnecting` until the stream delivers
policy and `notificationsUnavailable` after a failed stream attempt. `ready`
requires known notification policy. `actions.canStart` depends only on the
session, speech configuration, permission, and settings, so explicit recording works during
a notification outage.

For completion notifications that precede runtime idle, `ThreadActivityService`
waits at most five seconds outside the actor/mailbox. Beyond 256 waiting
completions, a new one is announced without a recognition target. The transient
envelope retains its original event token, policy generation, and exact
subscribers. New subscribers cannot receive an old
completion. Waiting continues while an in-place replacement snapshot is
installed. Authority loss, a failed replacement, or timeout produces an
announcement without a recognition target. A newer activity token leaves the
old target stale rather than granting access to the newer work.

### Automatic turn freshness

Client protocol 153 requires a nonnegative safe-integer `userInputRevision` in
`input-context` and automatic turn notification envelopes. This is a durable
tenant-, principal-, and thread-scoped counter, independent of the broader
activity token. Fresh composer, direct-input, and nonblocking question-response
admissions advance it in their admission transaction; composer and direct-input
first sends do the same. Mutation replay, explicit retry, restored drafts,
cancellation, lifecycle changes, interaction responses, automation, agent and
Tool-client messages, completion callbacks, and forks do not advance it.

The queued row retains its user-message classification. The actor manager
captures the current revision and supersession synchronously when it first
observes completion or live progress, before delayed persistence and notification
callbacks. Completion identities retain their first capture together with the
voice audience watermark. Pending or retry-wait user messages supersede the
response. A dispatching or uncertain user Steer also supersedes it unless its
reconciliation token appears in that response's complete correlation set.
In-flight Submit is excluded because the source turn's own input can still be
awaiting acknowledgement. This uses normalized application observations for
all compiled backends; provider protocols are unchanged.

A response superseded at capture still reaches its script hook, but produces no
voice frame. Its deferred switch/end-interaction commands are explicitly retired
on the client through `turn_cancelled`.
Otherwise the frame keeps the captured revision even if another message is
admitted while publication waits. Missing recognition authority does not remove
playback freshness. Before first speech, native reads the source thread's
`input-context`; a greater current revision silently drops the entire item with
`superseded_by_input`. The notification ID remains deduplicated, the source
turn's deferred actions are discarded before reply-drain bookkeeping, and the
next item drains. Reserving a turn item invalidates idle controls without
replacing the retained voice destination; only authorized playback adopts its
source, including when speech proceeds after a temporary read failure. Unpinning
during validation cannot retain an unplayed source. A 404 drops the item;
authentication loss uses normal
disconnect handling. A temporary or server failure allows speech to proceed.

Automatic recording keeps the existing activity-token, source-turn, policy,
and eligibility checks and also checks the message revision before its start
cue, after the cue, and after recognition-session readiness immediately before
microphone start. The original automatic-start identity survives default Keep
listening adoption. Stale or ineligible startup discards its unused journal,
including an empty adopted slot, without a failure cue or interruption record.
Context failure and arming timeout use the same pre-audio cleanup and report
their normal error. Manual starts, replay, client-directed starts, and recovery
retries do not acquire this automatic gate.

The checks establish freshness at the server read, not an atomic audio-start
precondition. Input admitted after the last read can still race playback or
microphone startup. Started playback continues; captured user speech keeps its
normal admission semantics. An input withdrawn after completion still leaves
the older notice superseded. An already accepted input in an overlapping newer
provider turn can precede capture and leave an old announcement playable without
recognition authority. No source-turn history ledger is inferred to close that
case.

## Turn reply replay

The footer’s speaker passes the displayed Full text or the displayed Summary text and its revision. `client.replay_turn` keeps the authorized server phase-selection contract through `GET /api/threads/:threadId/turns/:turnId/reply-speech`. The native `speakReply` bridge distinguishes the displayed variants from a phase-selected assistant result. Each retains its own content identity for queue deduplication.

Arguments
are validated first. It then requires a started session, ready speech
configuration and credential, and a bound connection; otherwise, including with
Audio mode Off, it fails with `voice_not_ready`, whose message is "Voice is not
ready yet." Microphone permission and notification policy are not required. It
returns the published snapshot.

Native speaks the sections in notification order (provisional, partial, unclassified,
final) with the same per-part `NativeSpeechText` cleanup and truncation notice
as a completion notice, but never a context line, whatever
`readAloud` selects. Empty prepared text fails with
`voice_reply_empty`. The active item's title, shown on the voice card and the
media notification, is display-only. It is the WebView's `threadTitle` when that
is not blank. Otherwise it comes from the visible foreground thread, retained
voice target, or saved default thread when one matches, and is otherwise null. The title is kept
with the stored request, so a settings rebuild keeps it.

The replay is a local queue item with no server envelope. Its event, shown as
`active.eventKind`, is `replay`. Its ID is a fresh UUID that never enters
notification deduplication. Its playback is user-requested and independent of
notification policy. At speech completion, current `autoListen` can authorize
one new recording on the replay's thread in either Input or Speak mode.
The runtime requires `manualListenStatus` to be `ready` in a fresh `input-context`,
captures that response's activity token, and rechecks both after the start cue.
It never compares the historical replay turn with the current source turn or
uses a notification's historical activity token. Dormant and running threads
can accept a reply when current manual-input policy allows it; ordinary input
admission and the existing Queue/Steer preference remain authoritative. Invalid
current availability or changed activity before capture ends the replay without
recording. Playback remains available for unwritable threads.
The replay's target is independent of foreground/default/pinning and preserves
`nextRecordingTarget`. Auto-listen Off during validation, arming, or ordinary
capture cancels the continuation; explicit retargeting or Keep listening adopts
it under the existing manual recording rules. Late callbacks cannot reopen it.
Its identity is the thread and turn ID; a request for a turn whose speech is
already queued or playing returns the current snapshot without adding. Once
speech finishes, another replay can queue behind its follow-up recording.
It counts against the
64-item and 256 KiB queue limits after normal progress eviction. Before evicting
anything, native checks whether the replay would fit once every pending progress
item had yielded. If it would not, the request fails with `voice_queue_full` and
the queue is left unchanged; no progress is evicted for a refused replay. Queue
drop counts report automatic items only.

A replay joins the queue behind current speech, recording, or saved-recording
recovery, and plays in Input and Speak mode. Drain skips notification
eligibility for it, so `onlyVoiceThread`, `ignoreOtherDevices`, notification
enablement, silence, and policy generation do not apply. Stream loss and a
policy change keep pending and active replays. A pending replay starts once
a cancelled automatic item has left. Locally switching Speak to Input stops
playback and clears pending replays. Off and connection changes clear them
with the rest of the queue. When the foreground
service stops, for example when Android destroys it while the process survives,
native cancels the active item and clears pending replays without counting
them as drops. Drain would not filter a replay later, so it would otherwise play
whenever the service next started. Pending automatic items stay queued and face
notification eligibility when drain resumes. A settings change rebuilds a
pending replay from its stored request with the current cleanup setting, and the
speech text limit chunks it when it starts. Next ends the replay's speech and
skips its follow-up; Record starts an explicit reply to its thread regardless
of Auto-listen. Playback Stop cancels the interaction, clears the queue, and
releases the retained voice destination.
Completing or skipping a replay never discards
client turn actions, completes a notification ID, or signals reply drain. A
speech configuration change, permanent focus loss or a pause longer than ten
seconds ends playback. An explicit Stop still clears pending agent client actions.

An agent's `client.replay_turn` reaches native as a `replay_turn` client
command, whose strict keys include `turnId` and `assistantResult`. The server
resolves the tool's defaults, the source thread and its most recent ended
turn, so the command always names both. Native builds
the bridge request from the command's `threadId`, `turnId`, `assistantResult`,
and `threadTitle` alone and validates it exactly as `speakReply`'s, so a
malformed command fails with the same field code, such as `invalid_turnId`. An
expired command is a `noop` with `expired`, as for other commands. Audio mode
Off is then a `noop` with `voice_off`, checked before readiness. Otherwise the
command calls the bridge's queue function and publishes state before answering:

| Outcome | Result |
| --- | --- |
| The replay is the active item after queueing | `applied`, `replay_playing` |
| The replay waits behind other voice work | `applied`, `replay_queued` |
| That thread and turn's speech is already playing or pending | `noop`, `replay_already_queued` |
| No started session, speech not ready, or no binding | `noop`, `voice_not_ready` |
| Empty prepared text | `failed`, `voice_reply_empty` |
| The replay does not fit the queue | `failed`, `voice_queue_full` |

The command applies at once and is never staged in the turn-settlement queue.
Staging keys on the agent's source turn, so it would suppress that turn's
completion follow-up listen and replace the turn's other staged actions. The
queued item is the same local replay the speaker creates, so everything above
applies to it unchanged, and one turn's replay is a duplicate whichever path
queued it. The bridge still treats a duplicate as success.

## Activity authority and live progress

`GET /api/threads/:threadId/input-context` returns current non-attaching runtime
authority, activity token, user-input revision, run state, automatic listening
eligibility, manual listening status and any available normalized steering
target. Reading it never attaches a backend.

In client protocol 212, `manualListenStatus` is `ready` for a writable thread
that can accept a new attempt, including a dormant thread. It is `initializing`
during execution startup or an authoritative turn transition when cached
policy and durable state permit input. A runtime transition during the cached
policy read can also return `initializing` to require a fresh check.
Other targets return `unavailable`. Only Hands-free navigation waits for a cold
destination. A manual start or replay still requires immediate readiness.

Activity tokens are independent of inventory revisions. Admission and manual
lifecycle changes advance a durable activity revision. A Park or Settle applied
at the end of the selected turn preserves the final reply's listening token,
including when the provider reports idle separately. The conversation owner's
generation, whether authority is current or being re-established, run state,
settlement, the source turn and its status, and blocking interactions also
contribute. Projection generation does not. An in-place replacement snapshot
that preserves those facts keeps the token. An input-context read during an
in-place replacement waits up to five seconds for its outcome, without
attaching or calling the provider. After an equivalent replacement it answers
with the same token and current authority; after a failed or unfinished
replacement it answers `unavailable`. A failed replacement, and recovery after
one, count as loss of authority. An authoritative terminal bookend and
its matching idle settlement share one token, including when either is observed
through a replacement snapshot. Metadata-only edits do not invalidate it.
Runtime eviction, restart, or newer work prevents token reuse. Eligibility
additionally checks available workspace/project/thread state, pending queue
work, and mutation recovery.

Input context advertises Steer for a running, eligible target with room in
the queue. Unclaimed ordinary messages can wait while voice steers the
active turn. A retrying, claimed or uncertain ordinary submission or a
blocking failure prevents new Steers. A Steer undergoing automatic checks
can admit another Steer behind it. Direct voice uses its explicit
Queue fallback when the target becomes stale or the ordering check fails.
Queue capacity still applies.

Only a provider-qualified `liveProgress` event can trigger progress. The actor
checks that the projected item is complete, nonempty provisional or partial assistant text
on the active turn and that projection generation survived applying the event.
The manager resolves normalized identities; the notification lifecycle requires
a currently admitted Sedes submission. Item/turn identity supplies deduplication.
The projector retains updates to server-private turn completion correlations
even when no visible turn field changes. Such updates produce no browser delta
but immediately become available to live-progress admission checks.

Codex marks completed commentary and partial answers. Provisional updates emit
`turn.progress` with `progress.phase: provisional`; substantive partial answers
emit `turn.partial` with `progress.phase: partial`. Their delivery controls are
independent, and `turn.partial` starts with script disabled and voice `none`.
Neither event permits `speakThenListen`. The native queue preserves partial
answers at completion-notice priority and only evicts provisional progress. A partial
answer never supplies authoritative turn completion or callback evidence. Pi SDK marks a completed assistant message that
contains a tool call and ended for tool use; an aborted or errored message is
not progress because its tools never run. Claude marks the completed tool-use
group or its later live classification. OpenCode marks completed tool-call
commentary after a fresh native step-ended event confirms its tools have
settled, while the turn is still running. Delayed events for steps already
completed in the baseline stay silent. History replay, replacement snapshots,
and terminal backfill do not carry this provenance. Native Pi, Grok, and
Antigravity currently emit no live-progress provenance for these notifications;
transcript response-phase classification alone does not authorize them.

## Interrupt by voice

Native voice bridge v30 exposes Android's device-only `interruptByVoice`
preference and `active.interruption`. When armed, the bar shows
**Speaking · Listening** during playback and **Listening** during handoff.
The `speechDetected` flag tracks the local detector's volume reduction,
clears on a false alarm and stays set during a confirmed handoff.
The agent settings allowlist
excludes this switch. Android checks the routed source and sink before arming,
then runs local speech detection and a residual echo check.

On API 31 and later, `NativeVoiceDuplex` uses the device's existing microphone
preference. The phone speaker and matched Bluetooth headsets use paired
communication audio. A Bluetooth media speaker with no matching call profile
uses the built-in mic. Selecting a built-in mic explicitly also keeps Classic
and LE headphones on media output. An unavailable explicit headset or an
ambiguous call profile cannot silently select the phone mic. On API 31–32
only one unambiguous external media candidate can be tried. Starting a
Bluetooth call route there requires an explicit headset selection.

Split routing keeps `MODE_NORMAL`, `USAGE_MEDIA` playback and a separate
`VOICE_RECOGNITION` recorder. It never sets or clears a communication
device. The live track must route to the intended output before the mic
opens. The actual input must be built-in and match any explicit preference.
On API 36 and later each stream must report exactly one device. The source
ID stays fixed through handoff. The media destination is rechecked until
the recorder attaches. Losing the speaker after that does not end a healthy
phone-mic recording. If monitoring ends, the existing media track can
continue without reopening it. Each new chunk checks for a headset call
profile that connected after media playback started.

The detector checks echo against 60 ms of aligned audio so that a short
pitch match alone does not suppress a different voice. Three voiced 20 ms
frames lower playback. Confirmation requires four more voiced frames in a
320 ms window after allowing 100 ms for the gain change. An unconfirmed
candidate restores playback. Each TTS request owns its own microphone history.
A device change that breaks pairing retires monitoring. Communication
playback switches back to media output. Duck requests and transient focus loss
disarm the monitor during playback. Once reserved for recording, the microphone
follows the capture focus rules.

A confirmation reserves the existing AudioRecord before retiring the output
generation. A bounded in-memory queue holds up to five seconds including
up to one second of pre-roll through target validation and recognition startup.
The recording completion timer starts at confirmation. New speech and
the buffered frames share the ordinary capture policy and recording journal
only after validation. Both readiness checks share six 250 ms retries while
the destination is initializing and its input revision stays the same. The
detector marks speech through the confirmation sample, preserving the first
words even when the longer endpointing window averages them into silence.
A failed handoff releases the mic and advances the playback queue. No extra
server event or remote microphone control is involved.

Once monitoring starts, `actions.canRetarget` keeps the playback shortcut
available between chunks without showing **Listening** during gaps.
`retargetInterruption` requires the current connection, interaction ID
and visible thread. The voice owner orders this command with
confirmation. It changes the reply destination shown in the bar and notification
without altering the source notification, its follow-up or the queue. The
destination follows the same streamed reply through gaps and its final
notification. If monitoring stops, Hands-free playback displays the spoken
thread again. Ordinary **Record reply** still uses the chosen destination.
Confirmation freezes that choice for both input
checks and the thread's Queue or Steer preference. A refused target never
falls back to the spoken thread.

## Hands-free

**Record after notifications** edits `autoListen` and **Interrupt spoken
replies** edits `interruptByVoice`. **Auto-send after silence** shows and
writes the inverse of `keepListeningByDefault`. The ∞ control continues to
address the current recording. Only **Rearm after each send** controls the
temporary Hands-free session in the sheet.

Holding **Record** and confirming **Start recording** from the Voice
sheet’s **Rearm after each send** shortcut both pass `continuous: true`
to `startManualListen`. The sheet offers
this action in Input and Speak when manual recording is available and no
saved dictation needs recovery. It uses the voice bar's destination policy
and prompts for a thread if needed. Holding **Send** and toggling the repeat icon
in the sheet both call `setContinuousDictation` with the current recording ID
and desired boolean `enabled`. Neither ends the recording, changes Keep
listening or submits the message.
Before speech, a toggle restarts the speech-start interval. After speech, the
normal silence deadline still applies. A tap, silence endpoint or Android
background Send uses the current mode. If silence ends capture during a hold,
the hold can still toggle the next mic start while the same recording finishes
recognition or submission. A new recording ID, disconnect or uncertain
admission closes that window. The snapshot carries `active.continuous` set
to true throughout the session. This intent lives on the device in the active
interaction and never enters saved settings or admission recovery.

The Android notification uses the same **Speaking · Listening** and
**Listening** labels as the bar. It hides
the **Auto-listen** action (`rearm`) for the duration of the session.
During Hands-free playback, the app's `stopCurrentInteraction` and the
notification's `stop` action end the session and preserve queued replies.

A current, matching direct receipt in `queued`, `submitting` or `accepted`, or a
confirmed composer admission, can reserve the next manual interaction before
the local queue drains. Each iteration has a new recording ID and uses the
confirmed destination, current settings and normal target checks. While an
admitted first turn starts, both clients allow up to six additional initial
eligibility checks at 250 ms intervals. The turn can change activity token
without changing the user input revision. A changed input revision during
validation prevents capture. The loop preserves thread admission and delivery policy.

A foreground change to another thread moves a Hands-free recording only before
speech detection. An open microphone keeps capturing during the switch. The
pre-speech timeout restarts when the target is ready if speech has yet to begin.
Speech detection and silence endpoints still apply during validation. The
runtime holds delivery until the destination is confirmed. Once speech starts,
the recording keeps its destination through recognition and admission.
The most recently selected thread becomes the next destination on success. Explicit retargeting can still move the entire recording.
The title, route highlight and Target shortcut use the native recording target.
Hiding the app or refreshing the same thread leaves the destination intact.

A switch during capture or for the next recording has one ten-second readiness
window. Both clients retry `manualListenStatus: "initializing"` after 250 ms,
then every 500 ms while the user input revision is unchanged. The deadline
includes outstanding context requests and subsequent startup checks. Only
`ready` permits capture to start or a pending delivery to proceed. A refusal,
request error, changed input revision or expired deadline ends the attempt.
Stop and a newer destination invalidate outstanding checks. This window is
independent of same-thread rearming and the optional wait for spoken progress.

On Android, Speak with `interruptByVoice`, positive speech gain and
`keepListeningByDefault` off bypasses the first-update lookup and wait.
After admission, the oldest eligible audible item may play before microphone
startup. The same check runs during startup, on queue arrivals and after
silent navigation settles. The capture lock serializes the speech-onset check
with the last accepted PCM frame. A silent recording can yield only when
automatically rearmed. Manual starts, explicit retargets, **Listen now**,
held recordings, blank retries, recognized text and detected speech all
protect the current capture. Silent Auto-listens keep their queue positions.

An early opening only takes the mic once its next speech request has text.
During a gap it returns to the front of the audible queue with the drained
prefix intact. An append, yield or terminal can make speech ready again.
If all words have already played, the terminal leaves the mic open unless a
deferred action from that turn still requires an input freshness check.
The usual two-second urgent and sixty-second ordinary wait limits still apply
while the microphone owns the slot.

During playback the active item reserves the Hands-free destination separately
from the spoken thread. It consumes the ordinary follow-up and carries the
reservation through subsequent audible items without opening a mic between
them. The normal interruption eligibility rules still apply. A confirmed
interruption records for the spoken thread unless explicitly retargeted. After a successful send or a
blank automatic interruption, the session returns to its reserved destination
or a newer navigation. Natural playback completion revalidates the destination
and suppresses the start cue. Stop or a disconnected client ends the reservation.

On Android, an armed mic can continue into the next recording when the last
reply drains and the reserved destination matches the reply target. The audio
worker retains the recorder and focus while the runtime checks the destination,
opens recognition and verifies readiness. It buffers up to five seconds locally
and discards the buffer on cancellation or failed validation. A confirmed
interruption takes priority. Otherwise only frames read after drain enter the
buffer, with a residual echo check for the first 300 ms. The ordinary capture
policy sees the buffered samples before the queue can preempt a silent mic.
Only the last chunk of a reply is eligible. Another destination or an already
queued reply releases the monitor. Consecutive chunks and replies can reuse
the communication route. If the local buffer expires, the speaker changes
or the user disables interruptions before attachment, Sedes drops the buffer
and continues ordinary capture after validation. Loss of microphone permission
or permanent loss of audio focus stops the handoff.

The device preference `waitForFirstUpdate` defaults to false. A recording can
span other input on the same thread, so the client refreshes the input revision
just before submission. If the optional lookup fails or takes over two seconds,
delivery proceeds without the wait. A lookup required for direct Steer keeps
its normal admission checks. With spoken
progress and message playback enabled, a confirmed Submit can reserve the slot
in `waiting_for_update` for up to eight seconds before audio starts. A Queue or
Steer receipt takes the immediate path. The runtime can select the first matching
`turn.progress` or `turn.completed` item from the local queue, including an
early opening or an item received before the admission receipt. The match uses
the connection, thread, input revision, turn identity and available client origin.
Silent progress does not end the wait. A matching silent completion reopens
the microphone immediately. Audible updates drain before the microphone reopens.
Both paths consume the completion's possible follow-up once. Other items retain their
relative order. Timeout or navigation before playback returns unheard speech to
the queue. An explicit **Listen now** skips that update and **Stop** ends the
session without clearing other replies. No preference can start a session by itself.

In Speak mode, an explicit blank completion bypasses the queue, event
announcement, speech and automatic follow-up. At least one selected result
section must be present. All present sections must contain only separators,
controls or format characters, or be empty, without a truncation marker.
Clients still remember the event ID and release dependent client commands.
An existing first-update wait can consume the matching turn ID directly,
including when the completion precedes the submission receipt.

The snapshot keeps `queue.count` for all pending interactions. The voice bar
uses `queue.audibleCount` during playback and listening. An early opening and
its sealed notification occupy one position. Silent follow-up listens contribute
only to the total count.

## Android home screen widget

`NativeVoiceRuntime.publish()` projects the current session into a
`NativeVoiceWidgetState` for all widget instances, including when the service
detaches. The widget reuses the notification's target precedence and the
runtime's action flags. The launcher receives a title, status and immutable
pending intents. Each control carries an opaque process-local key scoped to
the connection, service session, idle destination, default, interaction and
recording. Explicit broadcasts only reach the existing runtime. A cold
receiver refreshes the bar with **Open Sedes**.

The widget and floating bar share the indicator colors, checked mode menu
and mode switch rules. The launcher opens the four mode rows in a separate
non-exported task. Its opaque key also tracks the settings revision, mode and
local call generation, independently of recording and picker actions.
Off and Realtime can show this menu without an attached speech service.
When switching to Input or Speak requires a service start, the focused,
unlocked menu owns permission and startup through attachment. Only then
does the runtime save the mode. The menu never reports Chat or floating
bar visibility. When leaving a call, the runtime checks speech setup and
permission before requesting shutdown. It waits for the call's service to
detach, then rechecks the visible requester, connection, settings, call and
permission before starting speech and again at attachment.

`NativeVoiceCallControls` projects call actions for both bars. A widget call
or camera start opens `NativeVoiceCallActivity` directly with an immutable
intent. Its key must still match the widget mode and the current action.
The activity owns the foreground handoff independently of the overlay.
Call starts check availability once, then validate the default thread if
needed. No additional Realtime polling runs for the widget. Mute, hang up
and stop camera use broadcasts scoped to the current call generation.

Device mode changes preserve capture across Input and Speak. Leaving
speech ends the Hands-free loop, retains held audio and saves an explicit
Send interrupted during recognition. Once a request is journaled, changing
modes locally allows it to settle without reopening the microphone. Even
in Off or Realtime, registration and CSRF retries keep the same mutation
ID. An uncertain outcome still requires read-only reconciliation. Remote
settings commands keep the existing pending-recording guard.

The native picker runs in a separate task and never reports WebView visibility.
It pages through all-scope mention candidates, supplementing the omitted anchor
and saved default from thread summaries. With no usable anchor it accepts a
typed thread search. Both picker and Home recheck the selected summary and
the original session, settings and destination on the voice handler before
using the same next-target or recording retarget operation as the voice card.
The encrypted recording manifest carries a widget-origin marker only on
widget captures. It preserves speech-only delivery through recovery Send.
These controls require no additional service, persistent target or bridge fields.

## Foreground composer handoff

Before native direct-input admission, a completed nonblank recording can transfer
to the foreground composer. Native Activity visibility and the WebView's current
foreground thread identify a possible destination. The client rechecks document
visibility and its registered active live Chat composer against that exact
thread, publishing `foreground.composerAvailable`; an empty draft is eligible,
and keyboard focus is irrelevant. TUI, historical views, another thread, and
background recording retain native direct input. Widget-initiated recordings
also retain direct input if the matching composer becomes visible before
capture finishes. The Sedes server does not choose this route or receive client-selected
foreground authority.

Native offers completed text through the transient `composerHandoff` event,
carrying profile, origin, authenticated identity, connection generation, handoff
and recording IDs, target thread, text, and the frozen delivery mode. The client
claims that exact offer with `claimComposerHandoff` before adopting it; native
rechecks its binding, generation, visibility, destination, and active ownership.
`completeComposerHandoff` reports acceptance or refusal and requires
`submissionPending`, which can be true only for accepted ownership. A claimed
in-memory reservation hides its raw recording from native recovery and admission repair.
It survives visibility changes, Stop, Off, service detachment, and a connection
or identity change until completion. Only its handoff ID and original expected
connection generation can settle that reservation's captured binding and
recording. Ownership and submission settlement use that same original identity;
neither can mutate a replacement connection or a newer recording. Other bridge
commands retain the current-generation fence.

Acceptance retires only the original recording. Refusal restores its existing
raw recovery if the original binding is active, or leaves the adopted recording
for recovery on that binding's next reconnect, without reporting an error on
another binding. If no client claims the offer within 15 seconds, native retains
the recording for explicit recovery; an offered handoff never falls back to a
separate native submission.

Claiming also establishes a separate, in-memory presentation hold, keyed by the
original binding, connection generation, and handoff ID. It blocks queue drain
and all deferred agent client actions, including navigation-only thread switches.
The hold survives Stop ending the active recording after claim. This lets a
superseded turn's navigation be discarded with its stale reply. Accepting
ownership immediately retires the native recording. When `submissionPending`
is true, the hold remains
until `settleComposerSubmission` reports that the captured save/send attempt has
settled. Its required `admittedMode` carries the receipt's resolved delivery mode
or null for a failed attempt or draft-only repair. The client observes
the attempt independently of the mounted composer and sends settlement after
ownership completion, including when a completion acknowledgment was lost.
Settlement also retires the original claimed recording if the ownership command
itself never arrived; it is sent only after the composer has adopted the text.
Draft-only acceptance and refusal release the hold immediately.

Hands-free keeps the active slot cancellable through settlement.
A live, accepted handoff with confirmed admission can reserve a new recording.
Otherwise settlement releases playback through its existing input-revision check.
Server admission is sufficient; provider execution and transcript materialization
are not prerequisites. Save/send failures leave recovery with the composer and
never restore a native sender for adopted text. Navigation, backgrounding,
ordinary interaction Stop, and service detachment preserve pending holds. Off
and connection changes clear presentation holds with their queues. Late or
duplicate settlements cannot release a newer hold, stop a newer recording, or
change another connection. Holds expire 90 seconds after claim, reporting
`composer_submission_uncertain` only in their original current connection and
releasing presentation without inferring admission or rejection. This preserves
the existing advisory playback policy during uncertain delivery and does not
eliminate the documented freshness-read race.

After awaiting the claim, the client rechecks the latest foreground view,
recording identity, and registered composer before capturing content, with no
further asynchronous gap before adoption. The composer captures its latest local
draft, prepends recognized speech to the text body with a blank line, and retains
thread references and all structured context: skill, attachments, excerpts,
notes, and Tasks. It validates the shared 256 KiB UTF-8 raw and aggregate
materialized input limits, including selected Tasks' captured content, before
adopting any content. A conflict, an in-progress draft mutation, or an uneditable
composer refuses adoption and keeps native speech recovery available.

After local acceptance, native retires its recording instead of allocating a
direct-input submission. The ordinary composer owns saving, sending, clearing,
rollback, and UI recovery. Each live composer send keeps the original thread's
event stream open through draft save and delivery, even if navigation releases
the selected thread. The send releases its reference on success or failure.
Voice exposes no separate Send or Resume for accepted speech.
A pending attachment upload or known Send restriction may retain the
combined draft with a notice to send manually when ready. Foreground voice uses
native's frozen Queue/Steer choice rather than changing the client's preference;
idle input uses Submit. If the frozen Steer is unavailable while Queue remains
available, the same captured input uses Queue. Existing capability and target
validation still govern Steer. Voice submission does not refocus the composer or
open the keyboard.
Blank completion, a recognized automatic stop command, and cancellation do not
adopt or send a draft. Explicit voice Send remains literal and follows the same
handoff eligibility as automatic completion. Successful composer submission uses
its existing capture-and-clear behavior, preserving subsequent typing and normal
input recovery. All compiled backends retain their existing
normalized input and attachment paths; no provider-private payload enters the
bridge.

## Direct input admission

This path applies when a foreground composer handoff is not offered, including
background recording and a destination that is not the active live Chat.
`POST /api/threads/:threadId/inputs` accepts one strict shape:

```json
{
  "mutationId": "a UUID",
  "text": "Recognized text",
  "runningPolicy": { "mode": "queue" }
}
```

The request requires `X-Sedes-Client` from registration; a supplied `origin` body
field is rejected. Server admission adds the registered client ID to the internal
request before computing its durable receipt identity.

Steer uses `{ "mode": "steer", "target": { "kind": "turn", "turnId": "..." },
"onUnavailable": "queue" }`, or a normalized `{ "kind": "conversation" }`
target where supported. A stale valid target becomes queue delivery. It is
never silently replaced by a newer turn target. Blocking queue work, as defined
for input-context above, also queues a valid Steer. A Steer request for an
unbound thread or for a backend without Steer is rejected with
`invalid_transition`, as are unsupported target shapes. Idle delivery submits
immediately under normal backend capabilities.

Text has a 262,144-byte UTF-8 limit. The route's 2,097,152-byte JSON parser runs
before the ordinary smaller parser so JSON escaping cannot reject otherwise
valid bounded text. Both limits are enforced. Admission is serialized with
other thread mutations and rechecks runtime generation and inventory inside
the observed-runtime commit boundary. The transaction commits a principal-wide
immutable receipt with either first-send preparation or queue insertion. No
provider call is awaited inside that transaction. Unbound threads use the
ordinary creation coordinator; bound threads use the ordinary durable queue.
Neither path reads, consumes, or overwrites the composer draft.

For a bound thread, the browser reserves an admitted ordinary user `submit`'s
position in the live transcript immediately. It shows a content-loading
placeholder until the complete message is available, without briefly exposing
queue controls. This presentation is shared with other out-of-composer user
submissions; it does not change delivery semantics. Incomplete queue summaries
are never rendered as truncated transcript bubbles. The thread-scoped
`GET /api/threads/:threadId/queued-inputs/:queuedInputId` reads immutable full
content and retained delivery state under the authenticated principal. It is
read-only and does not attach a runtime. A missing queue row alone does not
establish acceptance or cancellation: the browser retains the provisional
message until an exact delivery-operation match or authoritative retained
state resolves it. Exhausted content reads or unavailable content capacity show
a content-loading error with a read-only retry; they do not report a delivery
failure or resubmit input. Queue, Steer, attributed inputs, and failed or uncertain
deliveries retain their existing presentation and controls. Views without the
live transcript retain the pending-input surface.

Local full-text presentation and **Seek on send** use the transient
`inputSubmitted` bridge event.
Only a current, uncancelled ordinary Submit from the active interaction may
emit it while its target is the visible foreground thread. The event carries
the receipt's exact operation/thread IDs, its queued-input ID when present,
the native binding/generation, and the exact finalized text from the authenticated
request before journal cleanup. Text is nonblank and bounded by the 256 KiB
direct-input limit. The event is neither journaled nor replayed, and routine
snapshots continue to omit transcript content. Native
rechecks visibility and ownership before dispatch, and the WebView rejects
stale, duplicate, unhydrated, or foreign events. Hidden Chat, targeted history,
late receipt recovery, and submissions from another device do not trigger a
seek. The handoff seeds or enriches the exact operation's complete provisional
content, including when the receipt precedes the queue event. An already
materialized or retired operation cannot be resurrected. Native content is
presentation data, not proof of provider acceptance. Typed Send and this local
event share the same animation and pinning
path, including when the user item appeared before the receipt. Routine
sending states stay internal; complete provisional bubbles have no preview label.
Unresolved delivery still carries its required indication, and failed inputs
retain their recovery controls.

A first send to an unbound thread requires interactive presentation and the
thread's required first-submission settings, as the composer does. If the
thread revision changes between that validation and the commit, readiness and
backend validation run again, up to three attempts. A concurrent rename
therefore passes, while continued changes return a retryable 503. Once the
receipt commits, a failed provider step becomes the receipt's dispatch outcome
rather than an error response. Replaying the same mutation ID resumes that
send's unfinished creation reservation and returns the receipt. Native voice
does not replay after it has read a receipt, because it treats a `submitting`
receipt as delivered. An interrupted voice first send is therefore recovered
from the thread's first-send recovery card, like a composer first send.

Admission responses separate transient from definitive refusals:

- 503 `runtime_unavailable` with `retryable: true` means the input was not
  admitted yet and the same mutation ID can be retried. It covers a change of
  runtime authority, a transitional runtime (starting, awaiting idle, in-place
  replacement, or stopping), a thread still being created, a supported delivery
  mode that is currently unavailable (including a queue at its 500-item limit),
  and a thread revision that kept changing through three first-send validation
  attempts.
- 400 `invalid_transition` is definitive. It covers an unavailable, archived,
  or snoozed thread; an unsupported or wrong-kind Steer target; Steer to an
  unbound thread; a non-interactive thread or one without the required delivery
  mode; missing first-send settings; and a thread whose creation needs recovery.
- 409 `operation_outcome_uncertain` means an uncertain thread operation or a
  Steer awaiting materialization must be resolved first.

`GET /api/input-receipts/:mutationId` returns `{ status: "found", receipt }` or
`{ status: "notObserved" }`. The lookup is read-only. The receipt contains
immutable `admittedMode`, thread, operation, and optional queue identity
alongside current dispatch mode and status. An explicit queue retry carries the
same input forward, and the receipt reports the latest row in that retry chain.
A force-reset creation attempt reports `failed`. Diagnostics are bounded to 500
UTF-16 units without splitting a surrogate pair. A stored receipt or an
input-context response that cannot be presented is a server error, never a
client error that could read as a rejected admission. Reusing an ID with
different text, origin, policy, or target conflicts, including when the changed
target is another thread. Lookup is principal scoped. The bounded identity proof survives queue/thread retention so
an old ID cannot create a second input elsewhere.

Origins are committed with admission, and an explicit retry inherits the
original origin. Turn attribution follows the first normalized user item and is
immutable once established; a subsequent steer cannot transfer ownership of an
active turn to another device.

## Native cancellation and recovery

The following journal and receipt rules govern native direct-input submission,
not speech already accepted by the foreground composer. Native freezes text,
target, origin, and delivery policy when recognition finalizes. Blank text, using
the same whitespace as ECMAScript `trim()` on the server, is not submitted. Native persists `prepared`, then `possiblySubmitted`
before crossing the network boundary. A response must match the same mutation
and thread.

A found receipt, including one still `queued` or `submitting`, is a definitive
admission: native removes the journal entry, and dispatch belongs to the
thread. A receipt that reports failure, recovery, or cancellation is surfaced
as an error. A completed 4xx response is a definitive rejection unless it is a
401, a CSRF 403 (`csrf_token_invalid`), 408, 429, or a 409
`operation_outcome_uncertain`, which the user can resolve before an explicit
Resume. For a definitive rejection, native removes the entry, finishes the
item, and reports `input_rejected` with the server's message, bounded to 500
UTF-16 units. A transient 503 admission refusal is not a rejection; it is an
unknown outcome. A CSRF rejection refreshes the session and
resends the same request once. If cancellation intent exists by then, nothing
was admitted and the entry resolves silently.

Any other outcome is unknown and starts read-only receipt reconciliation. If
the first lookup is uncertain, native releases the active slot so queued notices
and explicit recording continue. The entry stays in recovery, and native
reports `input_outcome_uncertain` once for it. It then reads the receipt again
with backoff from 2 seconds, doubling to 60, for at most eight attempts.
Session establishment and the first policy frame of each notification stream
restart that budget. A POST that completes after a reconnect to the same
binding is reconciled read-only in the same way; another binding's entry waits
until that binding reconnects. Recovery status is `possiblySubmitted` while a POST or CSRF
refresh is in flight, `reconciling` while a receipt read is in flight, and
otherwise `uncertain`.

Native never resends automatically. Explicit Resume reads the receipt and may
resend the same immutable request when none is observed. `discardInput`
(`{ expectedConnectionGeneration, mutationId }`) cancels any in-flight POST,
CSRF refresh, or receipt read for the entry, removes it, and finishes the
active item it owned. It cannot withdraw input Sedes already received.

Stop, Off, logout, or profile departure persist cancellation intent before any
later retry can occur; a POST already in flight still reports its own outcome.
Callbacks are fenced by connection, provider configuration, and request identity. Read-only
reconciliation can still settle a cancelled record; a missing receipt is not
evidence that the original request cannot arrive later. Only a new explicit
Resume authorizes another POST with that same identity. A speech provider change
cancels only media-dependent work; a usable finalized transcript, including its
success cue, submission, or admission continues. Failure cues and pending
recognition retries are cancelled.

## Recording coordinator and recovery

`NativeVoiceRecording` owns both ordinary and held dictation; there is no separate
one-recording/one-transcription path. Interaction, recording, physical capture,
segment, recognition attempt and admission mutation identities are distinct.
The audio callback feeds a bounded 64-frame/307,200-byte queue. Storage and
recognition run off the runtime actor and microphone callback. Queue overflow
stops capture and retains the accepted prefix; it never silently drops PCM.
`finishRecord` unblocks AudioRecord without invalidating its generation and
publishes capture-ended only after accepted callbacks return and hardware cleanup.
Cancel invalidates the generation instead.

The device-owned `keepListeningByDefault` setting defaults to
false and is shared by the quick sheet and Settings → Voice. Each new manual or
automatic recording freezes that preference. When enabled, durable adoption and
held capture policy must succeed before the microphone starts; unavailable
storage or a saved recording occupying the slot blocks capture. Preference
edits affect future recordings, while the infinity control changes only the
current recording. The strict settings contract requires the field.
Freezing an enabled default selects held capture. Manual, replay, and non-turn
starts clear all pending client actions and reset submission signalling before
asynchronous preflight or adoption. Automatic turn starts defer that global
reset until the final gate succeeds and microphone ownership begins; an obsolete
start discards only its source turn's actions and preserves unrelated actions and
submission signalling. An automatic start
retains its original freshness and current notification-policy checks until
microphone startup; default adoption cannot authorize an obsolete turn's
recording. After microphone ownership is established, the adopted recording
remains independent of automatic notification policy.
Operational preflight, journal, and recognition startup failures, including an
arming timeout before the ready gate starts, discard their empty recording while
preserving the ordinary failure cue and report. Stale or ineligible gate results
remain quiet; context-read errors and an arming timeout during the ready gate
report the failure without a cue or an empty interrupted recording.
An unresolved retained dictation blocks default-held manual and automatic starts
before target validation or the start cue, and makes `actions.canStart` false.

The first accepted Keep listening enable adopts the complete recording,
suppresses ordinary endpoints while adoption becomes durable, and
makes automatic notification policy changes unable to cancel it. A late command
cannot revive an ended recording. Turning it off retains the audio/results and
resets ordinary speech-wait, completion, and silence clocks. Prior detected speech
or recognized text chooses the fresh clock phase. Frozen `longDictationTimeoutMs`
defaults to 3,600,000 and accepts whole minutes from 60,000 through 86,400,000.
The first adoption starts a `SystemClock.elapsedRealtime()` deadline, including
suspend; no toggle resets it. Expiration drains recognition into a retained ready
draft without admission. Recording settings edits apply to future recordings.

The voice toolbar is one 60 px row at every width, with a two-line text block
beside 40 px action buttons. Hands-free keeps Stop and Listen now
visible during the wait and spoken replies. Ordinary playback uses
Next, Stop, Record from left to right. Next hides during synthesis and playback when
the queue count is zero and Auto-listen is off. Queue and settings updates restore it without moving Stop
or Record.
Recording uses Keep listening, Cancel, Send. During Listening on a different
available viewed thread, a Target this thread button with the Locate icon
precedes Keep listening. The idle retained-target shortcut uses the same icon,
labelled Target this thread for an available viewed thread and Release voice
target otherwise. Armed Android playback also offers Target this thread.
The Listening shortcut calls the same `retargetActiveRecognition` command as the
chevron picker:
the recording ID, captured audio/text, Keep listening setting, and queued replies
are preserved. The command makes an automatic capture explicit and clears
deferred client voice actions; queued replies retain their original destinations
and may later Auto-listen on those threads. The shortcut stays visible but
disabled while a mutation is pending or retargeting is unavailable, with Cancel
still enabled. It hides after an acknowledged matching destination or when
Listening ends. Its press joins the existing repeat-tap guard so a quick second
tap cannot activate text or the picker at the disappearing button's position.
Idle omits unavailable target and Stop controls, reclaiming their width for status
text. Record/Send remains at the
right edge. Active preparation keeps its action slots and shows progress in the
primary slot.

The voice bar uses `active.recognitionThreadId` for recording and
`active.interruption.threadId` when present during playback, otherwise
`active.threadId`. The reserved destination for **Listen now** can differ.
Each native update supplies the current item as the queue advances or
Auto-listen begins.

On Android and Electron, `active.continuous` keeps a repeat icon
visible through every Hands-free phase. The icon, card edge, tile and phase
label are purple while the target Chat is visible and red elsewhere,
including when the thread drawer covers Chat. Outside Hands-free, Android
uses blue for recording and playback in the visible target Chat and red
elsewhere. Electron uses blue during playback and red during recording
on every view.

While listening, native voice bridge v30 includes `active.recording.speechDetected`
only after the current capture policy has detected speech. Android and Electron
publish the first detection once. Pauses and Keep listening changes preserve
it. A fresh recording or blank retry gets a new capture policy. A confirmed
Android interruption already has speech evidence when listening starts.
The voice bar uses this flag for the microphone dot.

The existing animated status icon opens the quick sheet and carries a small
caret. The title/status area opens the voice target thread. A separate 14 px
chevron in a 24 px tap area sits immediately after the title and opens the
anchored target picker. It shares the title line rather than reserving a full
control column, and its tap area takes precedence over the thread overlay.
Choosing a target does not navigate or save a default. Quick and full settings
share the default-thread picker. Mobile pickers leave search unfocused to avoid
opening the keyboard. Long text truncates without reducing the 15 px title or
13 px status fonts. Reconnecting and error details use the existing status line.
On narrow text columns, a spinner beside the thread title replaces the
Reconnecting hint and its leading dot so the full phase word stays readable.
The hint remains when no thread title is shown, and Reconnecting remains in
the title tooltip and live status announcement.
The idle target shortcut releases retention when the card displays a different
retained thread from the one being viewed, or when no thread is visible. An
explicit choice or a matching visible thread hides the redundant target
shortcut. Idle navigation changes the next target; same-route foreground
updates preserve it. During Hands-free the runtime also tracks
the destination for the next message. Keep listening changes automatic stopping;
Send can explicitly finish either ordinary or held capture through the same
recording identity, endpoint fences, recognition drain, and admission path.
Saved-dictation stages retain three positions for Retry/Resume, Discard, and
Send, with unavailable actions disabled. An older saved draft marks the
quick-controls icon and opens recovery without adding another row.

`NativeVoiceSegmenter` counts real 24 kHz samples and analyzes absolute 100 ms
frames. The onset threshold is 0.012 RMS. After speech starts, both the
segmenter and capture policy use 0.004 (Quiet), 0.005 (Everyday) or 0.008
(Loud) to distinguish pauses. All audio is kept. A 1,200 ms
quiet run after speech seals a segment; after `min(30 seconds, hard limit / 2)`,
200 ms quiet is sufficient. Hard limits are at most 60 seconds, rounded down to
100 ms frames against provider capacity, and must allow at least five seconds.
One second remains local for a hard cut at the lowest-energy eligible frame in
that tail, with ties choosing the latest frame. Cuts cannot retract uploaded
samples. Silence without detected speech reaches the hard limit. Every accepted
real sample belongs to exactly one segment; a short final tail is zero-padded
to 100 ms with padding tracked separately. No overlap, word deduplication, or
text rewriting is applied. Results remain verbatim in storage; assembly trims
outer whitespace per result and joins nonblank segments with one space.

Only whole-recording completion produces feedback or input. Explicit Send is
literal, including a spoken stop command, and blank Send does not rearm. Ordinary
automatic completion applies the existing whole-utterance stop-command rule and
speech-detected blank retry. Send freezes the target and waits for every accepted
sample to resolve before either transferring speech to the eligible foreground
composer or preparing one immutable ordinary direct input.

When Android Hands-free finishes a recording in the background with
**Follow composer mode** enabled, it reads the destination thread's summary
while the audio drains. The saved mode, or Queue on lookup failure or
timeout after two seconds, is recorded with the finish intent. A blank
result cancels the lookup. The direct send still checks the current Steer
target before submission. Switching threads after speech begins keeps
Queue for the original destination. Voice interruptions use their own
lookup at the start of the interruption.

`NativeDictationStore` owns encrypted, backup-excluded recording files under the
profile and authenticated Sedes binding. Independent one-second PCM blocks,
checkpoint watermarks, bounded metadata, and recognized-prefix records use
AES-GCM with owner/type/identity authenticated data. The serial storage executor
orders adoption, accepted PCM, result persistence, reclamation, and tombstones.
Manifest version 2 freezes the preferred microphone identity with the recording
configuration. Encryption framing and checkpoint format remain version 1.
Older manifests are unsupported and their recordings remain unavailable, with
files preserved for explicit discard; there is no migration. Finish or copy saved
dictation before upgrading.
Successful text is durable before corresponding audio is deleted. Each recording
allows 32 MiB unresolved PCM and 128 unresolved segments; the global 64 MiB disk
budget includes ciphertext, metadata, temporary writes and reserved staging.
Complete speech and Chat draft text use the shared 256 KiB UTF-8 thread-input
limit; individual recognition results retain their 64 KiB bound.
Overflow retains the bounded recognized prefix and offending result for Copy
and Discard. Nothing is silently truncated to make Send succeed.

Interrupted adopted recordings release hardware and block new capture/queue drain
before admission handoff. An interruption with no retained audio samples,
recognized text or send request releases its empty slot after serialized
settlement; it reports the interruption without publishing an empty ready draft.
Audio that failed to reach storage does not keep an otherwise empty record alive
only until restart. Startup cancellation settles its never-captured journal
directly, without an intermediate interruption write.
Unreadable storage remains preserved. Restart restores only the draft and immutable admission
request; it cannot resume the microphone, recognition, or POST automatically.
Missing interior audio blocks Send. `captureIncomplete` records an abnormal end
or a storage gap; it does not prove that meaningful speech was lost. The UI
reports **Recording interrupted**. Explicit recovery Send accepts the saved
trailing boundary and durably records that intent before admission; its bridge
command has no separate acknowledgement flag. No background retry can accept it.
Key, corruption, and disk failures
preserve recording files and expose unavailable recovery, rather than resetting
them. Unknown targets are null and cannot open a thread. A bootstrap storage
failure without a recoverable item reports storage readiness with an explicit
reconnect action; it does not invent a saved-dictation phase. Profile removal
revokes its write generation before serialized deletion and reports deletion
failures even when credential cleanup succeeds.

Recognition Retry uses the frozen provider/endpoint/model and fresh effective
limits. It needs an enabled, ready voice session (including that service's
microphone permission prerequisite) but opens no microphone and sends no message.
Copy and Discard need no speech readiness. Complete recovery Send needs Sedes
admission readiness. A recognition failure after Send revokes automatic admission,
even when recognition later succeeds; the user presses Send again.
Normal finish intents (Send, automatic completion, and Retry) are not presented
as failure reasons. The original live Send keeps its live controls, including
Stop during admission; an active recovery Retry or Send uses the recovery controls.

**Add to composer** explicitly reads recognized text through
`readRecognizedRecordingText`. Native checks the connection generation, binding,
recording ID and recovery revision before and after the storage read. Text is
returned only by this command, never by routine state snapshots. The client
opens the original thread and waits for its active composer, cancelling stale
handoffs and timing out a view that never finishes loading, reconnecting or
navigating back from a historical turn. Known read-only, archived, unavailable or recovery views refuse the
handoff immediately with guidance. That composer appends to its
current local draft, retaining skill, attachments and context, and rejects an
oversized result without truncation. Draft adoption updates the current values
before registration can accept a waiting handoff. Its existing autosave owns persistence;
the native recovery item is retained. A successful insertion is remembered for
that recording revision in the current voice store, preventing repeated taps
from appending duplicates. Connection changes invalidate these pending explicit
**Add to composer** handoffs.

The recording and final-input journal merge into one recovery item as soon as
an immutable mutation is allocated. Adopted input entries independently authenticate
their recording ID, preserving ownership if the recording manifest becomes unreadable.
Startup checks the recording, mutation, target, and request identities and repairs
a crash between journal save and handoff before publishing state. Generic
`resumeInput`/`discardInput` reject a recording-owned mutation with
`recording_recovery_required`. Recovery
Send first looks up the receipt and reuses the immutable request only when
eligible; Discard also works during an active recovery Retry or Send. It fences
matching callbacks and stops matching work, then durably records retirement
before removing the linked admission entry and recording files. Failure before
durable retirement preserves the draft for recovery. Startup completes interrupted
retirement before exposing generic recovery. A definitive pre-admission rejection
retains adopted text for Copy/Discard with Send disabled. A found receipt releases
the local recording and journal: subsequent dispatch belongs to the thread.
After handoff, uncertain admission releases the active slot for ordinary capture
and playback, while the older draft still blocks adoption of another recording.
Its callbacks cannot change a newer interaction's phase or resources. Stop during
recovered Send or recognition Retry preserves the draft; only its explicit
Discard action deletes it. First-handoff preparation excludes concurrent receipt
reconciliation. Never-adopted recordings release their spool as soon as the
durable input journal owns the request.

## Speech protocol and capability discovery

`NativeSpeechTransport` is a pure-Java OkHttp client shared by host tests and the
Android runtime. It opens `/realtime?intent=transcription` beneath the configured
API base, uses the GA session shape with PCM16LE mono at 24 kHz, and disables
provider turn detection/noise reduction. Capture starts only after the matching
`session.updated` acknowledgment. A connection is reusable across segments and
renews at a safe boundary before its monotonic lifetime expires.

Android upload quality is a separate encrypted device record, version 1, leaving
the voice settings and binding-specific thread selections intact.
`setSpeechAudioQuality` uses the connection generation and expected upload
preference revision. Changes are blocked while recording. The selection freezes
for active capture and automatic reconnects; an explicit saved-recording Retry
uses the current selection. It is excluded from saved semantic configuration.

Original quality uses standard PCM/Base64 unless fresh selected-model discovery
advertises `realtime_extensions.binary_audio_input` version 1 and PCM24 support.
High and Low require advertised Ogg Opus support and encode at 64 or 24 kbit/s.
Direct OpenAI never sends the extension. Binary modes request
`session.extensions.binary_audio_input: {"version":1}` with format
`{"type":"audio/pcm","rate":24000}` or
`{"type":"audio/ogg","codec":"opus"}`. The accepted format and extension
must match before any audio; unsupported selections fail without a codec change.
The existing discovery contract remains required, but the new extension is optional.

`NativeVoiceOpusEncoder` uses MediaCodec with a streaming Ogg writer, preserving
the PCM journal and segmenter's upload watermark. `NativeVoiceOpusConfig`
normalizes Android's combined `AOPUSHDR`/`AOPUSDLY`/`AOPUSPRL` encoder metadata
and documented separate CSD buffers. The nanosecond codec delay supplies pre-skip
on the Ogg clock, including when the embedded header uses the encoder input clock.
Each segment has a fresh mono
logical Ogg stream with separate OpusHead/Tags pages and a final EOS audio page.
Messages carry complete pages, without continued packets. Granules use 48 kHz
units, with final granule equal to codec pre-skip plus twice the source 24 kHz
sample count. Before signaling codec EOS, the encoder supplies enough zero PCM
to cover the declared codec delay, accounting for any partial-frame padding
already supplied. It does not rely on Android adding a final lookahead packet.
This padding is excluded from the source count and trimmed by the final granule;
the existing short-segment padding remains source audio. Queues are bounded and
repeated commit attempts finalize the encoder only once. Server inference
continues to consume normalized 16 kHz.

At most one committed job and one following upload buffer exist on the provider.
The next buffer opens only after the previous commit acknowledgment. Match
results by connection, segment attempt and item ID, and track `previous_item_id`
within each connection. Persist commit intent before transmission; the per-job
upload acknowledgment wait is bounded separately to five minutes and remaining
session lifetime. The result deadline starts on commit acknowledgment, which
confirms server receipt rather than durable storage. Deltas never submit partial
input. The upload pump retains unsent PCM in the spool and pauses at the 512 KiB
WebSocket queue bound. Buffer accounting resets after acknowledged commits;
there is no ten-minute cumulative recognition cap. Synthesis keeps its separate
limits.

An adopted recording continues capture during allowlisted transient network,
timeout, model-busy and retryable provider failures. It retries unresolved work
at delays of 1, 2, 4, 8 and 16 seconds, bounded by 60 seconds from the first
failure through recovery, including handshakes. An affected prepared or committed
segment requires a durably saved matching result. When only an open upload was
affected, a ready replacement session that accepts that upload ends the episode;
the next segment boundary does not extend an already recovered outage. A fresh
connection/attempt fences stale responses. Possibly committed recognition can
repeat and incur provider cost; providers offer no durable recognition receipt
or idempotent replay key. Already resolved audio is never replayed. Permanent
failure, exhausted recovery, configuration or queue/storage failure interrupts
capture and retains the draft. Never-adopted recordings use ordinary failure
behavior. Transport cancellation closes the actual socket/call, including a
request waiting for headers.

`NativeSpeechCatalog` keeps advisory picker discovery separate from capture
preflight. Its encrypted one-hour cache is scoped to the binding, provider,
endpoint, credential and selected STT/TTS models. Refresh never rewrites choices,
requests microphone permission or starts capture. Authentication rejection
invalidates the catalog; temporary refresh errors retain matching choices.

Every own-server recording start and explicit recognition Retry makes a fresh
authenticated `/audio/capabilities` request. Its selected transcription entry
must include the required numeric `realtime` fields: `max_buffer_bytes`,
`max_message_bytes`, `max_output_bytes`, `idle_timeout_seconds`, and
`max_session_seconds`. Require at least 8,192 message bytes, 524,288 output
bytes, 40 idle seconds, and five seconds of PCM after rounding. Byte limits are integers; finite positive timeout seconds may be fractional and
are conservatively rounded down to milliseconds. Buffer capacity is the
server/model effective minimum. Fresh-session timing must fit 30 seconds of
microphone arming, 1.1 seconds before the first upload, the greater of the hard
segment and full previous result deadline, a new result deadline, and a
30-second margin. Frozen capabilities, not picker data,
authorize the operation. Retry refuses immutable saved ranges that no longer fit
lowered limits.

Hosted transcription supports exactly `gpt-live-transcribe`, `gpt-transcribe`,
`gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, and `whisper-1`. Each start/Retry
opens and validates a fresh configured session without depending on `/models`.
The hosted policy uses at most 60-second segments and a one-hour session ceiling.
A valid upgrade Date and session expiry establish a conservative monotonic
deadline; own-server deadlines use the advertised lifetime from the instant
before connection creation. Lifetime checks use an injected suspend-inclusive
clock and leave enough time for committed and buffered work. Model-list hints
cannot authorize unlisted models or substitute missing expiry information.

Fixture coverage does not establish live provider compatibility or segmentation
quality. The default and every enabled hosted model require real repeated-commit,
Date/expiry, session-renewal and audio-corpus validation before release, including
quiet speech, names, repeated words, long pauses and forced boundaries. Do not
work around failed validation with transcript deduplication or disabled default
voice.

## Audio output and focus

`NativeSpeechText` converts each complete notification part from CommonMark/GFM
to speech text before assembly and request chunking. Context, result sections,
and truncation notices are independent documents, joined with paragraph pauses;
an unfinished code fence in one part cannot swallow another. The
device-owned `cleanSpeechText` setting defaults to true. It removes formatting delimiters,
reads link labels and image descriptions, preserves code contents and ordinary
symbols, and keeps paragraph/list pauses, ordered-list numbers, table cell
separators, checkbox meaning, and footnote contents with numbered references.
Hidden link destinations and code-fence language labels are omitted. Literal HTML
source is preserved. Parser nesting is bounded.
Disabling cleanup preserves the original single-newline assembly. Original envelopes,
transcripts, and shared backend notifications are never rewritten; the speech
server receives the prepared text without a second cleanup pass. Changing this
setting rebuilds pending utterances from their original envelopes or replay
requests and applies to future items without interrupting the active utterance.
If cleanup removes all speech from nonblank Markdown such as `---`, an
eligible follow-up listen can still run without a speech request. A reply
that was blank before cleanup skips the entire voice event in Speak mode.

HTTP TTS completion is distinct from AudioTrack drain. A logical item stays
active through all chunks, actual drain, recognition, and input admission.
A blank chunk or a successful response that produces no audio is skipped;
speech continues and keeps the follow-up listen. Provider request failures
remain errors. The PCM producer writes an app-private cache spool; a single 64 KiB
playback pump reads it. A chunk may end inside a sample: its odd byte is carried
into the next chunk, and a trailing half sample is dropped. A request is bounded
by ten minutes of PCM and 256 MiB of disk data. Startup pre-roll applies only to
a cold start; a track opened within 1.4 seconds of earlier playback skips it.
At end of stream, bounded nonblocking silence primes the output buffer when
short audio or a final tail after underrun cannot reach Android's start threshold.
Drain waits only for the original audio frames and discards remaining silence;
the shared drain deadline and generation checks bound priming and cancellation.
Drain, cancellation, or error removes the spool, and process initialization
prunes files left by process loss without deleting other live audio owners.

Playback requests transient audio focus and capture requests exclusive
transient focus. One focus entry is held across consecutive chunks, cues, and
capture, and released 1.4 seconds after the last request ends unless another
starts. Changing between playback and capture requests the new focus before
abandoning the old entry. Callbacks from a replaced entry are ignored. A
ducking loss lowers playback volume to 35%. A transient loss pauses the track
for up to ten seconds. The next track on that focus entry also waits for gain.
Drain and route-switch deadlines exclude paused time. If the pause expires,
playback stops quietly as it does on permanent loss.

Capture and reserved microphone handoffs continue through both transient events.
If Android then silences that microphone, the runtime handles it as focus loss
so a failure cue cannot take focus back from the competing app.
Permanent focus loss interrupts playback and capture. Adopted
recordings retain their accepted audio and results, with a best-effort failure
cue only when it can play without reclaiming lost focus. Ordinary playback or
never-adopted capture keeps its quiet external-stop behavior. Focus loss after
graceful capture finish cannot discard recognition already draining. Permanent
loss during the focus hold prevents a silent retry. After release the recorder
must request focus again. The active item retains its identity while automatic
listening revalidates its target. A late validation response cannot restart
interrupted capture.
If usable text was already captured and only its success cue was interrupted,
the runtime continues
submitting that text exactly once. An unrelated error awaiting its failure cue
still reports that original error. Queued items retain their normal advancement
policy.

`NativeVoiceInput` stores a preferred input's type, usable stable address, and
product name. Each capture resolves it against fresh Android device enumeration;
connection-local device IDs never define the saved preference. With a stable
address, type/address must match uniquely; otherwise type/name must match uniquely.
Transient USB card addresses and redacted Bluetooth addresses are excluded.
No match or multiple matches report `microphone_device_unavailable` and retain
the preference. `inputDevicesChanged` refreshes the open picker after device
callbacks; reconnecting only affects future capture and never resumes an
interrupted recording. A null preference explicitly delegates input choice to
Android.

A Bluetooth SCO or LE input enters communication mode. On API 31 and newer,
the preference identifies the communication output. Native selects that output
and lets Android select its paired input for `VOICE_COMMUNICATION`; their
product names need not match. Before accepting audio, native verifies the
preferred output is uniquely resolved and active, the routed input has the
same Bluetooth type, and any addresses visible on both endpoints agree.
Capture then stops if the input ID or selected communication output changes.
Earlier versions start SCO and resolve the preferred input after the link is
ready. Recording waits up to five seconds for the route, then fails with
`microphone_route_failed`. Playback failures report `speech_timeout`,
`audio_focus_unavailable`, `empty_pcm_stream`, `playback_drain_timeout`, or the
fallback `playback_failed`. Capture failures report
`microphone_permission_required`, `audio_focus_unavailable`,
`microphone_device_unavailable`, `microphone_route_failed`,
`microphone_silenced`, `microphone_format_unavailable`,
`microphone_read_failed`, or the fallback `microphone_failed`. Failure to
obtain focus (`audio_focus_unavailable`) remains an error. Permanent loss after
acquisition interrupts an adopted recording with recovery. Routing is monitored
on every supported API (29+): allow initial establishment, validate an explicitly
selected input, then freeze the actual route and interrupt on loss/change.
AudioRecordingCallback plus the initial active recording configuration
detect Android client silencing even while zero PCM continues. Quiet PCM alone is not
microphone failure. Callbacks are capture-generation fenced and unregistered on
cleanup. The service renews its bounded ten-minute wake lock every five minutes
during active voice interactions, including speech waiting for more reply text.
Idle, retained-draft recovery and service teardown release the lock.

Speech synthesis sends one complete bounded text chunk to `/audio/speech` and
consumes its raw 24 kHz PCM response incrementally. Outgoing transcription
buffers, request deadlines, and streamed audio bytes are bounded. The incoming
WebSocket message limit is the smaller of 512 KiB and the provider output limit,
checked before JSON parsing; OkHttp has already
buffered that message before delivering it to the listener. Local Next/Stop
intent remains authoritative even if a provider completes concurrently.
Recognition reconnection and replay follow the coordinator's bounded policy above. OkHttp may repeat a pre-upgrade WebSocket GET after HTTP 503 with
`Retry-After: 0`; no session or audio has been sent at that point.

## Electron runtime

`ElectronVoiceRuntime` implements the shared `NativeVoicePlugin` surface in the
bundled renderer. It owns notification policy, playback ordering, deferred client
controls, target selection, recording state, and composer handoff. Its separate
authenticated Sedes connection validates the selected profile and principal,
registers voice capabilities, and receives live notification frames. Transient
control-connection failures retry registration every five seconds, including
while voice is Off. The same binding's in-memory resume token preserves its
origin client ID until the server session expires; it is never persisted and is
cleared on disconnect, binding changes, and authoritative session rejection.
Each replacement clears active audio, queued playback, and
deferred actions; failed speech and input requests are never replayed. Rejected
credentials, identity changes, replacement by another window, and a failed
notification stream require an explicit reconnect or Resume voice action.
Direct input uses the same normalized request and receipt
contracts as Android. All provider-specific speech traffic is independent of
the selected Sedes server and uses a directly reachable speech API.
All seven compiled backends use this shared application
path. Their existing input and notification capabilities remain authoritative:
Steer requires the current advertised target, and otherwise input queues through
the ordinary admission contract. No provider-private adapter or history shape
is exposed to the desktop voice runtime.

Electron upgrades stored preferences v1–5 with 100% Realtime gain. Each
Realtime call owns an AudioContext at the device sample rate. A muted audio
element keeps the remote stream playing in Chromium. Only the Web Audio
gain node sends it to the speakers, after media authorization. Call teardown
disconnects the nodes, clears the element and closes the context.

`ElectronVoiceAudio` captures the selected microphone with `getUserMedia` and
converts samples in a bundled AudioWorklet to mono 24 kHz signed PCM16.
Playback consumes bounded PCM chunks and waits for audio to drain before
eligible follow-up listening. Native window visibility drives foreground
routing while active audio disables Chromium background throttling. Suspend,
renderer replacement, window closure, and cancellation stop the current work.
There is no service, tray lifetime, or automatic microphone restart on wake.

The `ElectronSpeech` main-process plugin validates its IPC arguments and owns
HTTP/WebSocket transport. Endpoint-bearing calls require an explicit provider
(`openai` or `server`). OpenAI is restricted to `https://api.openai.com/v1`;
the server provider cannot use that host. Own-server recognition obtains fresh
capabilities. Hosted recognition uses the supported-model policy and validates
the acknowledged session expiry against the WebSocket upgrade's server Date;
its `/models` catalog is only a picker hint. Both use GA transcription
`session.update` with 24 kHz PCM and explicit commits. Hosted PCM synthesis accepts
`audio/pcm` or `application/octet-stream`; own-server response validation retains
its explicit PCM format contract.

Before creating speech connections, `tls-trust.mjs` adds the operating system's
trusted CAs to the current Node main-process thread's default CA set, preserving
bundled and extra roots. This covers Node fetch and `ws` without disabling chain
or hostname verification. Chromium continues to own ordinary renderer API trust.

Tokens are scoped to the complete normalized endpoint, entered in an isolated masked
dialog, and encrypted with Electron `safeStorage`; plaintext storage fails
closed. The renderer receives credential status only. Recognition requires
session acknowledgement before audio, correlates committed results, and bounds
both directions. Streamed speech waits for renderer acknowledgements so audio
cannot accumulate without a consumer.

Device preferences are persisted separately from connection-scoped default
thread selections. Microphone identities use `{ platform: "electron", deviceId,
name }`; Android identities retain their existing shape. Keep listening holds
recognition segments only in memory until Send, Cancel, or its configured
duration limit. Audio, transcripts, pending inputs, and recovery records are
never persisted by the desktop runtime. Shared recovery actions are unavailable.
See [Electron voice setup](../operator/clients/electron.md#voice) and
[desktop test coverage](../developer/native-voice-testing.md#electron-speech-transport).

Return to [Internals](index.md).
