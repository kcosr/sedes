# Native voice testing

Voice verification has separate host transport, Sedes pipeline, Android device,
and optional live OpenAI lanes. Report each lane independently. A successful
JVM run or instrumentation compilation does not establish microphone, playback,
Keystore, service, or packaged UI behavior on Android.

The host transport lane runs the same pure Java `NativeSpeechTransport` used by
Android against a real local OpenAI-compatible speech server over HTTP and
WebSocket. The speech server supervises deterministic Python workers in place
of model inference. There is no adapter service, mock Java transport, emulator,
or live provider call in this lane.

## Prerequisites

Use Node.js 24.18 or newer, JDK 21, and Android SDK 36 as documented in
[Android](../operator/clients/android.md). Install Sedes with
`env -u NODE_ENV npm ci`. The Gradle JVM lane needs the normal native project
dependencies and generated Capacitor configuration; on a fresh checkout run
`env -u NODE_ENV npm run android:sync` first.

Use a local checkout of
[openai-speech-server](https://github.com/kcosr/openai-speech-server) containing its Realtime
transcription implementation and `scripts/test-fixture.ts`. Install its locked
dependencies with `env -u NODE_ENV npm ci`. Set
`SEDES_SPEECH_SERVER_REPOSITORY` to that checkout's absolute path. The fixture
uses the selected checkout directly and records no deployment configuration;
it neither installs dependencies nor changes the checkout. Record both source
revisions when reporting a cross-repository run.

The deterministic speech workers require Python 3, `prlimit`, and ffmpeg with
audio decoding/resampling support, an Opus decoder, and the `libopus` encoder
used to generate host fixtures. Set `OPENAI_SPEECH_FFMPEG` to the absolute
ffmpeg executable when it is not `/usr/bin/ffmpeg`. A missing ffmpeg is a failed
prerequisite, not a reason to skip audio assertions. No GPU or speech model
installation is required for the fixture workers.

## Host transport lane

```sh
env -u NODE_ENV \
  SEDES_SPEECH_SERVER_REPOSITORY=/absolute/path/to/openai-speech-server \
  OPENAI_SPEECH_FFMPEG=/absolute/path/to/ffmpeg \
  npm run test:speech
```

The runner starts two speech servers on OS-assigned loopback ports with
independent fixture credentials and worker state. It invokes only
`NativeVoiceSpeechIntegrationTest` through Gradle's JVM test task. Ordinary
JVM runs skip this class unless the runner's explicit gate is set.

This lane verifies:

- Real HTTP speech streaming with byte-exact 24 kHz mono PCM16LE output and
  multiple delivery callbacks.
- A real Realtime transcription session and acknowledged configuration before
  audio append; explicit commit is required to start inference. The server
  normalizes the prerecorded 24 kHz PCM into 16 kHz worker input.
- Standard Base64 PCM without extensions, negotiated binary PCM, and negotiated
  Ogg Opus through the native streaming Ogg writer. Generated Opus fixtures
  exercise irregular final lengths and successive independent segments; normalized
  PCM hashes and duration are compared with ffmpeg's reference decode.
- One final result per committed recording, separate recordings, and no
  transcript replay into a new session.
- Cancellation after commit, suppression of a late result, cancellation of the
  worker, and a successful subsequent request.
- HTTP stream cancellation and failure after partial audio, without a false
  success or automatic request replay.
- Authentication failure on both HTTP and WebSocket before any worker request.
- Disposal of outstanding work when replacing the speech endpoint, with the
  replacement using an independent real server and credential.

`NativeSpeechTransportTest` supplies additional real loopback socket peers for
adversarial wire cases: session/item correlation, ignored optional events,
malformed messages and PCM, content types, arbitrary HTTP chunk boundaries,
timeouts, redirects, limits, and cancellation before response headers. These
are ordinary JVM checks. They complement the real-server lane.

`NativeOggOpusWriterTest` checks container framing and bounded buffering on the
host. `NativeVoiceOpusEncoderUnitTest` drives the production encoder through a
controlled codec boundary, covering explicit delay padding, delayed metadata,
backpressure, repeated finalization, and codecs with or without an extra EOS
packet. These checks do not execute MediaCodec.
`NativeVoiceOpusEncoderTest` exercises the actual Android MediaCodec at
both bitrates around codec-frame and final-segment boundaries, verifies exact
source granules, and checks Android decoder acceptance. `android:verify` compiles
that instrumentation; it does not execute the encoder on a device. A real-device
run and a paired speech corpus are needed to assess encoder behavior and
recognition accuracy. The host Opus lane uses real ffmpeg packets with the
production Java writer and transport, not the Android encoder.

The runner writes `test-results/speech-run-*` with `jvm.log`, a metadata-only
`result.json`, and local server logs. It closes owned servers and workers on
completion or failure. No transcript or credential is included in the live
smoke summary. The runner does not discover or use ambient provider keys.

## Electron speech transport

The desktop transport has a separate fixture lane; the Java `test:speech` lane
does not validate it. Run the actual Electron speech transport against the same
speech-server checkout and deterministic workers:

```sh
env -u NODE_ENV \
  SEDES_SPEECH_SERVER_REPOSITORY=/absolute/path/to/openai-speech-server \
  OPENAI_SPEECH_FFMPEG=/absolute/path/to/ffmpeg \
  npm run test:electron-speech
```

This lane requires no graphical Electron process, GPU, speech model, OpenCode
binary, or live provider. It covers streamed PCM, authenticated Realtime
recognition, sequential segments, cancellation, endpoint/token replacement,
and failure after partial audio. Record both repositories' revisions.

The ordinary unit suite also covers the desktop voice state machine, microphone
conversion, playback completion, IPC credentials, and permission policy. Hosted
OpenAI tests use deterministic HTTP/WebSocket responses for model discovery,
session acknowledgement and expiry, transcript correlation, streamed PCM,
cancellation, and provider-bound credentials; they do not call the live API.
TLS tests exercise real HTTPS and secure WebSocket handshakes with temporary
certificate authorities, including rejection of unknown roots and wrong
hostnames. The system-root getter is controlled for these Linux tests; macOS
Keychain trust still requires validation on the installed target application. The
browser E2E audio harness exercises the production AudioWorklet with real Web
Audio resampling and playback. Synthetic browser audio does not establish OS
microphone permissions, physical input quality, keyring behavior, Bluetooth
routing, or packaged desktop behavior. Before shipping each OS/architecture,
run the applicable Electron profile verification and exercise microphone grant
and denial, device removal, credential-dialog closure, minimize/restore,
sleep/wake, and application exit on that target. Desktop voice intentionally
has no durable recording recovery or automatic failed-input replay.

## Optional live OpenAI smoke

Run this lane only when live-provider usage is explicitly authorized and a
dedicated test credential is available. Supply `SEDES_SPEECH_TEST_API_KEY`
securely in the process environment, without putting its value in command
arguments, shell history, reports, or repository files. An ambient
`OPENAI_API_KEY` is deliberately insufficient.

```sh
env -u NODE_ENV SEDES_RUN_LIVE_OPENAI_SPEECH=1 npm run test:speech -- --live
```

This uses the same Java transport with `https://api.openai.com/v1`. It makes at
most one HTTP speech request for a fixed, non-sensitive phrase, then one
Realtime transcription session using those recorded PCM bytes. It checks the
recognized phrase without printing the transcript. Audio is capped at ten
seconds, each operation has a deadline, and neither request is retried. The
live test has a 90-second overall timeout; Gradle startup has a separate bounded
runner timeout.

The defaults are `gpt-live-transcribe`, `gpt-4o-mini-tts`, and `coral`. Explicit
test-only model or voice selection is available through
`SEDES_SPEECH_TEST_STT_MODEL`, `SEDES_SPEECH_TEST_TTS_MODEL`, and
`SEDES_SPEECH_TEST_VOICE`. These values do not change saved application settings.
This smoke establishes a bounded provider contract check; it does not establish
microphone recognition quality or Android device behavior.

## Sedes pipeline and packaged Android lanes

The pipeline fixture retains real Sedes and a supported stable stock OpenCode
release (minimum 2.3.0, tested through 2.3.0) with a loopback model endpoint. Set `SEDES_REAL_OPENCODE_EXECUTABLE` if `opencode2` is
not on PATH. Its speech fixture is the same real speech server used above.

```sh
env -u NODE_ENV SEDES_RUN_REAL_OPENCODE=1 \
  SEDES_SPEECH_SERVER_REPOSITORY=/absolute/path/to/openai-speech-server \
  OPENAI_SPEECH_FFMPEG=/absolute/path/to/ffmpeg \
  npm run test:voice
```

With no explicit Android serial, device cases are skipped. The host cases
verify streamed speech bytes, Realtime session/commit/result ordering,
normalization, and Sedes direct-input admission with unchanged drafts,
same-identity receipts, live completion delivery, and no notification replay.
The early-reply case attaches a paced Codex RPC fixture to the production
Sedes server. It runs the Electron voice client over application SSE and sends
its synthesis requests through the desktop transport to the loopback speech
server. The fixture withholds turn completion until PCM reaches the playback
sink. A Both-mode case exercises the three phrasing settings. Another host
case holds the next synthesis slot while sentences arrive, then checks that
the device sends the accumulated sentences together. Use physical-device
listening and output timestamps to evaluate
first audible word and inter-sentence gaps.

To measure desktop scheduling, add `SEDES_VOICE_DESKTOP_TIMING=1` to the host
pipeline environment and run `npm run test:voice -- tests/native-voice/desktop-playback-timing.test.ts`.
This lane runs the desktop voice runtime and speech transport against the same
worker in Chromium. It compares Responsive with Off using the first and last
non-silent samples in a 24 kHz Web Audio measurement graph. For Responsive, at
least 30 boundaries must have the next request's complete PCM available at
least 500 ms before the preceding audio ends. The p95 gap for those boundaries
must be at most 250 ms.

On Android, `NativeVoiceAudioTest.prefetchedPcmStartsWithinThePhysicalGapBudget`
checks the corresponding interval with AudioTrack presentation timestamps.
Run the instrumentation on the target device to qualify its output and listen
to representative replies to assess phrasing.

The application HTTP suite also covers CSRF, scope, body limits, parser bounds,
first-send readiness, queue/steer decisions, and read-only receipt recovery.

On a separate host with a disposable Android emulator, build and run:

```sh
env -u NODE_ENV npm run android:verify
env -u NODE_ENV SEDES_RUN_REAL_OPENCODE=1 \
  SEDES_SPEECH_SERVER_REPOSITORY=/absolute/path/to/openai-speech-server \
  OPENAI_SPEECH_FFMPEG=/absolute/path/to/ffmpeg \
  SEDES_VOICE_ANDROID_SERIAL=emulator-5580 npm run test:voice
```

Use `-t 'plays a held live Codex reply in the packaged Android background service'`
to select the four device cases. Each pairs through the Sedes HTTP API, saves the
credentials in the native keystores, enables early playback, and backgrounds
the Activity. The host waits for the registered client's input to be accepted
before it streams an answer. The fixture supplies 24 kHz PCM with zero startup pre-roll. Requests normally
supply one second of audio. The Park case extends the progress body so playback
is still in progress when the host schedules Park.

- All four cases select **Both**. The host supplies a short opening sentence and
  withholds further text until the notification type and thread title drain
  in the background. It checks that the preamble was the only synthesis request.
  For the final-answer and progress cases it then supplies enough words for the
  selected mode and checks that the opening sentences reach the speech server together.
- The final-answer case uses Responsive. The grouped opening drains while the
  turn is still running. The host releases the remaining text, completes the turn,
  and checks all three requests and physical drains in `android-early-reply.log`.
- The short-handoff case closes a Responsive final answer after streaming only
  “Yes. This”. The host verifies that the speech server receives one body request
  for “Yes. This is a test.” and that both preamble and body drain on AudioTrack.
- The progress case uses Balanced. Closing the commentary item releases its
  short remainder while the turn is still running. Android selects Next on a
  second commentary item. The host sends its remaining text and a distinct final answer.
  It checks the synthesis inputs, six physical drains, and zero microphone
  captures in `android-early-progress.log`.
- The Park case schedules Park when done after the progress body's AudioTrack
  playback head advances. It checks that the opening and suffix drain while the
  thread stays Active, the final answer plays, and the thread moves to Parked.
  See `android-early-park-progress.log`.

An explicit serial is required. The harness verifies that it is an emulator,
clears `dev.sedes.local` application data between scenarios, installs the
current APKs, and reverses only its owned Sedes
and speech-server ports. `SEDES_ADB_EXECUTABLE` selects adb when needed. Each
concurrent invocation must own its own disposable emulator. Do not disable
audio when checking AudioRecord or AudioTrack initialization.

The packaged conversation-cycle cases pair through the bundled UI. Their setup
chooses **Own speech server**, saves the endpoint, and enters
the fixture bearer token through the native credential dialog. Once authenticated
discovery is ready, it chooses models and a voice through the Settings pickers.
Capture receives deterministic 24 kHz PCM; speech uses real AudioTrack. The
fixture token is never entered into a WebView form.
Espresso targets the native dialog root explicitly while the asynchronous bridge
opens it, so the covered activity cannot be selected for credential entry.
Focus a scenario through the same coordinator, for example
`npm run test:voice -- -t 'Android speak/cycle'`.

Packaged cases cover Speak and Input cycles, background operation,
restoration after process restart, Record, Next, Stop, recording retargeting, lost
admission replies, lost sends, and cancellation of uncertain submissions.
The `Android speak/record` scenario presses **Record** during observed
AudioTrack speech playback with Auto-listen off and a different pinned default
thread. It requires a fresh manual recording and admission on the spoken source
thread. The `Android speak/next` scenario presses **Next** during observed
speech playback with Auto-listen on, then requires the interaction to finish
without audio capture, transcription, or input admission. Both use the actual
foreground-service notification controls.
The `Android speak/playback-stop` and
`Android speak/playback-stop-notification` scenarios press the card and
expanded-notification **Stop** controls during playback with Auto-listen on and
a replay queued. Both require an empty queue, no capture or input admission,
voice remaining enabled, and an advanced idle-target revision with the viewed
thread retained after Stop releases the playback destination. The notification
case delivers its actual
`PendingIntent` and waits for the service to handle it.
The `Android speak/retained-target` scenario checks that the visible card and
notification use the same destination and retain it after leaving the thread. It checks
that new notification recordings announce their destination, in-app recordings
skip the announcement, and the idle card's target shortcut releases retention
only when the card displays that fallback. It is labelled **Target this thread**
for an available viewed thread, or **Release voice target** otherwise.
Card title, route, button state, native
capabilities, and settings are observed separately.
The `Android speak/background-switch` scenario invokes the real
`client.switch_thread` agent tool through stock OpenCode after backgrounding
the paired client. With automatic listening disabled and the source thread
pinned as the default, it verifies reply playback followed by recognition and
admission on a different requested thread, with no navigation event or screen,
draft, or default-thread change on resume.
Background and other-thread native submissions preserve the unsent composer
and saved server draft. Foreground submission on the destination's live Chat
uses composer ownership and combines the latest draft context. Cases count real
model admissions and require one canonical user row for each accepted input.
Native automatic recovery is read-only; only **Resume input** resends. Startup
restores saved settings without spontaneously recording.

Device smoke cases run each native test class in a separate instrumentation
invocation with cleared application data, a 180-second deadline, and its own
instrumentation and logcat files. A timeout force-stops the app before the next
class runs. Cases exercise encrypted settings and credential persistence,
backup recovery, queue limits, durable dictation and ownership, native runtime
scheduling and cancellation, notification/SSE lifecycle, recognition feedback
cues, real AudioRecord, and AudioTrack streaming, focus, drain, underrun, and
cancellation. JVM checks cannot execute these Android framework and Keystore
paths.

`NativeVoiceRuntimeTest` instrumentation covers playback Stop from the app and
notification with empty and populated queues, different viewed and spoken
threads, pinned defaults, and pending explicit choices. Background cases cover
the saved default or no target. Delayed Stop checks cover cancellation across
unsent follow-up boundaries; stale commands cannot release a newer destination.

AudioTrack drain assertions use the actual written and playback-head frame
counts captured before track release. A held, stopped track must not complete;
after playback starts, completion requires every supplied frame to be consumed.
Short buffered playback is not judged by a fraction of elapsed wall-clock time.

Each packaged scenario reports observed `voiceResult` values to the host.
`audioSink: "AudioTrack"` requires the runtime-owned playing track's playback
head to advance. `speechPlayback` records advancement while speaking;
`audioSource: "deterministic-pcm"` identifies injected capture. The host checks
these values and the appropriate draft contract: native background/other-thread
submission preserves composer and server drafts, while foreground live Chat
submission combines and clears the captured composer draft. Injected PCM does
not establish real microphone speech quality.

Pipeline runs write `test-results/voice-run-*` with Sedes and speech-server
logs, instrumentation output, native screenshots, logcat, and content-free
voice authority diagnostics. Inspect active and settled screenshots. Cleanup
stops owned processes, removes owned adb reverse rules, and force-stops the
test app; the caller owns the emulator lifecycle.

Client tests cover the voice card across application screens and above the
mobile drawer, its thread-title and phase labels, settings-tile sheet opening,
body taps opening its thread, the target picker, and current-thread-first
pickers. Browser checks cover the compact row, stable Stop/Cancel and Record/Send
positions, hidden unavailable idle actions, conditional playback Next, and visual
and keyboard focus order in wide and narrow layouts.
The quick sheet covers mode changes with the speech credential gate,
Resume, switches, the default voice thread picker and playback filter, and its
Settings link. Other coverage includes per-binding visibility preferences, recent
errors, microphone labels, provider discovery, and the native credential bridge.
Pinned-default cases cover the idle card and explicit recording target, choosing
a missing or unavailable default, and native headset/notification starts, while
keeping active retargeting and automatic playback filtering independent.
Catalog tests cover owner/configuration scope and freshness; device cases cover
restoration, deferred session starts during bootstrap, background refresh,
request coalescing, invalidation, and retention
after temporary failures. Settings tests cover automatic freshness checks,
explicit Refresh, mode activation, and custom model/voice selection.

## Hands-free controls

On Android and Electron, open **Rearm after each send** in the Voice sheet.
With an existing target, verify the mic stays closed until **Start recording**.
Without a target, verify choosing a thread starts the recording. Compare
holding **Record** in **Input** and **Speak**. While recording, tap the repeat icon in the
sheet and hold **Send**. Verify each changes the session without sending
or losing speech. Check that **Keep listening**, **Auto-listen** and Android's
**Interrupt spoken replies** retain their settings.

Trigger several automatic recordings in a row with detected speech and
empty final transcripts. Each should return to **Listening** without a cue
or a message. Then say a request and verify one delivery. Repeat with
“stop listening” and with silence through the speech-start timeout.
Both should end the session without submitting anything.

On Android, enable **Follow composer mode** in Hands-free during a running
turn with Steer available. Leave a draft in the composer. Compare speaking
with the drawer open, with Sedes in the background and with the phone
locked. In the background only the spoken text should steer the current
turn and the draft should stay put. Repeat with Queue selected and with
**Follow composer mode** off. Both should queue behind the turn.

Watch the repeat icon through recording, sending, waiting and
playback. The card and icon should stay purple in the target chat and turn red when
the drawer covers it or another chat is visible. Check a narrow bar and
Android's large controls. During playback, test **Listen now** and **Stop**
separately. Confirm the next queued reply survives both actions.

## Android home screen widget checks

Run `NativeVoiceWidgetViewsTest` and the `widget*` cases in
`NativeVoiceRuntimeTest` on Android. Use a disposable profile for launcher
checks with **Sedes Voice** on the home screen.

1. In Input or Speak, compare the widget with the voice card and notification.
   Pick another thread, then tap the house. Confirm that the next target
   changes everywhere and that the viewed Chat, default and pin stay unchanged.
   Dismiss the picker and check that the launcher remains in front.
2. Start from the widget, enable Keep listening, change threads and send.
   Repeat with a draft open on the destination before Send. Verify speech
   alone arrives once. Repeat with a notification start to check composer handoff.
3. Let a recording finish during selection. Check the late selection cannot
   affect a subsequent recording. Check unavailable targets and double taps.
4. Stop the process with a control visible. Test cached controls after death
   and after a new session. Verify no microphone or send starts from an old
   control. Check Off, profile removal and disconnect clear the displayed title.
5. Upgrade with the widget in place. Resize between 256dp and 304dp and
   check the title and control positions during a Home lookup, recording and
   playback. Check light and dark launcher themes and increased text size.
6. With overlay access denied, tap the Sedes icon. Check all four modes,
   the checkmark, Back, outside dismissal and return to the launcher.
   Deny and grant microphone access from Off. Cancel or lock during startup
   and verify the old mode survives. Check a successful switch leaves the
   microphone idle.
7. With the floating bar off, call GPT and the default thread separately
   on a local fixture. Verify a single status lookup per tap, no polling,
   permission cancellation, another device's busy call and stale buttons.
   Check mute, unmute, camera start and stop, hang up and rapid second taps.
8. Run the `modeSwitch*` tests. Switch Input ↔ Speak during recording and
   Hands-free playback. Switch to Off and Realtime during ordinary capture,
   Keep listening, recognition after Send and an in-flight submission.
   Verify saved dictation, one submission and no unintended microphone restart.
   From a live call, deny microphone permission or remove speech setup and
   verify the call stays live. On success check that call teardown precedes
   speech service attachment. Exercise cancellation and a late attachment.

## Android Open link checks

Run `ClientLinkActivityTest` and the link cases in `NativeVoiceStartupTest`
with **Display over other apps** denied, then granted. Verify each background
case runs in its matching permission state. The tests intercept the outgoing
intent. On an unlocked phone, enable **Open link** for a test thread and
start each request on that phone.

1. Without overlay access, check a focused Sedes window can open an HTTPS
   link. Switch to another app before a second request completes. The link
   should be skipped and stay skipped when you return.
2. Grant access and close the floating bar. With another app in front,
   request a browser link and then a verified app link on separate turns.
   Confirm both open without returning to Sedes. Repeat with the icon visible.
3. Try a link while sharing the camera full-screen. Verify the camera
   stays open. Repeat with the camera in picture-in-picture and another
   app in front. The link should open without ending the share.
4. Lock the phone while a request is pending. Confirm nothing opens on
   unlock. Repeat after suspending the client for over 25 seconds. Revoke
   access and confirm background handoff is disabled again.

## Android floating voice checks

On a disposable Android 11 or later device, run `NativeVoiceShortcutTest`,
`NativeVoiceOverlayViewTest` and the `overlay*` cases in
`NativeVoiceRuntimeTest`. Grant microphone and **Display over other apps**
access for the window tests and check the skip count.

1. Open **Show floating bar** from Voice and from **Settings → Voice**.
   Try denying access, then granting it. Check that showing the controls
   starts neither recording nor a call.
2. Set **In-app voice bar** to **Always**. Drag the icon away from its
   default position. Verify both bars can appear together. Enable **Hide
   floating bar in Sedes** and switch between Sedes and another app twice.
   Check the icon returns to the same spot outside Sedes. Repeat after
   locking and unlocking, and after rotating the device in Sedes. With
   **Tap floating icon to record** enabled, verify no recording starts.
3. Use **Collapse bar** during a recording, then **Hide bar**. Check the
   recording survives both actions and the icon stays hidden after switching
   apps. Repeat using **Hide floating bar** while the icon is hidden in Sedes.
4. Upgrade over an installation with pinned voice shortcuts and a home
   widget. Open Sedes once. Confirm the retired shortcut is unavailable and
   **Floating voice** and the home widget still work.

## Android voice interruption checks

For an offline WebRTC check on a disposable Android device, grant
`RECORD_AUDIO` and run `NativeRealtimeVideoDeviceTest` with
`-e sedesPhoneMic true`. The local peer plays silent audio. Verify the
gain, duck, mute and resume assertions and the built-in input check.
This cannot measure acoustic echo.

On a physical phone, test both call targets with **Automatic**, then choose
**Media output + phone mic** and use a Bluetooth media speaker,
a headset with a call profile, and wired or USB headphones. Confirm the phone
mic stays active, even after muting and unmuting. Check privacy on unplug,
screen lock and focus changes. Compare 0%, 100% and 200% during a reply,
starting at low system volume. Check for echo, clipping and false interruptions.
Verify the same gain changes on Electron. Confirm tones and ordinary Speak
volume stay unchanged on both clients.

Try a notification, navigation prompt, alarm and incoming phone call during
Realtime, spoken replies and recording. Check both Android 10–11 and Android
12 or newer where available. The requesting app determines the type of loss.
For ducking, check that replies get quieter and recording continues. For
temporary loss, decline the call and check that the same Realtime call returns
with the previous mute setting. Answer a call and verify silence in both
directions and no speaker or Bluetooth route changes by Sedes, then check
route recovery. Verify that a paused spoken reply resumes within ten seconds
and stops after a longer interruption. Test Stop during the pause. Recording
should continue unless Android silences the input or the route fails. Try
Gboard voice typing and Assistant during capture. If Android silences Sedes
after focus changes, verify that recording stops without a failure tone and
the other app keeps focus.

The speaker test in `NativeVoiceAudioTest` opens Android's communication
route and records during silent PCM playback.
`handsFreeKeepsTheSameRecorderAfterNaturalDrain` checks recorder identity and
continued capture after playback ends. The split test uses the
emulator's media output as a stand-in and checks the live track, built-in
mic and normal audio mode. `NativeVoiceDuplexTest` checks the Bluetooth
profile choices separately. The interruption cases in
`NativeVoiceRuntimeTest` inject microphone frames through the playback pump,
detector and recording handoff. These tests cannot measure acoustic echo,
Bluetooth latency or the quality of a call profile.

For a physical check, use test threads where an unexpected send is harmless.
Start in **Speak** with **Record after notifications** and **Auto-send after silence**
off so you can review the destination and cancel before sending. Compare
**Interrupt spoken replies** off and on with each available route.

| Playback and microphone | Check |
| --- | --- |
| Phone speaker and built-in mic | Try a quiet room and a noisy room at normal and high playback volume. Count false triggers during uninterrupted replies. |
| Classic Bluetooth headset | Listen for changes in fidelity and gaps when the call profile activates or releases. Confirm both input and output stay on the headset. |
| LE Audio headset, when available | Repeat the same prompts and record route setup latency and any clipped first syllables. |
| Bluetooth speaker without call audio | Select **System default**. Check media playback stays on the speaker and speech near the phone can interrupt. Test quiet and loud playback for echo. |
| Bluetooth headphones and phone mic | Choose **Built-in** under **Microphone**. Verify that speech at the phone is captured while music-quality playback stays on the headphones. Repeat with Classic and LE where available, then restore **System default**. |

1. Let a long reply play. Verify the mic indicator on the voice bar and
   Android notification. A brief sound may lower volume, then volume should
   recover. With no user speech there should be no transcription or send.
2. Say a distinctive opening word over a progress update, an early reply and
   a final answer. Check the time to lower volume, the first word in the
   resulting message and the spoken thread's destination. Repeat with the
   screen locked after enabling Voice. Check **Send** and cancellation.
3. Enable **Auto-send after silence** to check sending on silence. With
   a different chat visible, test a running turn in both Queue and Steer,
   and an idle thread. Check an existing draft stays intact and two waiting
   replies resume in order. Repeat at the boundary between two replies.
4. Turn monitoring off during playback, switch outputs, disconnect the
   headset and cause permanent audio focus loss. Check that the mic closes and that
   monitoring cannot resume from a stale playback callback.
   Repeat with the Bluetooth speaker. Check that losing the output during
   the handoff cancels it and that the phone does not silently use a
   different mic when an explicitly selected headset is unavailable.
   After **Listening** appears, turn off the speaker and continue speaking.
   Check the phone-mic recording still completes and sends once.
   With **System default** selected, connect headphones during a long
   streamed reply. If media connects before call audio, check that the
   next chunk uses the headset mic once its call profile is available.
   Repeat with **Built-in** selected and check that the phone mic stays in use.
5. With **Interrupt spoken replies** on and **Auto-send after silence** on,
   enable **Wait for first update** and start Hands-free on A. Check the
   first recording stays open through a reply from B. Send to A. Check
   queued speech plays in order, then listening resumes without a start tone.
   Let A reply and speak immediately after its last syllable. Check that
   **Speaking · Listening** changes to **Listening**, the first word arrives
   intact and the end of the reply doesn't become part of the recording.
   Repeat without speaking and check there is no send. Include a long reply
   with several chunks and check that the Bluetooth route stays connected.
   Delay the thread check for more than five seconds, then verify a fresh mic
   opens and no expired speech reaches recognition.
   During silent listening let B reply again. Interrupt B when **Speaking · Listening**
   appears. Check the message reaches B and listening returns to A.
6. Repeat while speaking before B replies. Check the dot stays lit through
   a brief pause and playback waits. Try **Listen now** and **Stop** with
   two replies queued and check the second survives. Repeat while locked
   and check the delay between recording and playback. Verify
   the notification shows **Speaking · Listening** during playback only
   when armed and hides **Auto-listen** until the session ends.
7. While B shows **Speaking · Listening**, view A and tap **Target this thread**.
   Check the title and notification change to A while B keeps speaking. Check
   a brief sound shows the dot only while playback is quieter. Interrupt with
   a phrase and verify the dot stays on and only A receives the words. Repeat
   without interrupting and verify the next reply uses its own destination.

## Android Realtime camera checks

Start with **Video support** off. Verify ordinary calls to both destinations
use the audio-only offer, prompts and controls. Change the setting during a
call and verify only the next call negotiates video. Electron stays audio
only. Check both layouts at 360 dp with the price visible.

Run `WebViewCaptureIsolationTest`, `NativeRealtimeCameraPanelTest` and
`NativeRealtimeVideoDeviceTest` on a disposable Android installation. The
panel tests use fake media and require CAMERA permission. Their
picture-in-picture (PiP) cases require a supported device with PiP allowed
for Sedes. They check dismissal over Sedes and Android Settings by finishing
the camera activity. The tests that open the camera require a grant and
`-e sedesCamera true`. Use only a test scene or emulated lenses.
Both peers run locally. The local camera test uses WebRTC's built-in codec
list to exercise capture and repeated sharing on emulators.
`explicitlyAuthorizedCameraKeepsSendingInPictureInPicture` checks that
encoded frame and byte counters advance over both Sedes and Android
Settings without a camera foreground service. It also checks that the
sender detaches on dismissal. The production offer test requires an
H.264-capable device for the full capture check.

On a disposable emulator without a screen PIN, run
`NativeRealtimeCameraPanelTest` with `-e sedesScreenOff true` to exercise
sleep and wake with fake media. Check that locking cancels camera startup
and stops a default share. With **Keep sharing with screen off**
enabled, verify that a confirmed share survives without reopening the lens
and that a missing preview surface after unlock stops the share.
From full screen, unlock into a different app and lock again within two
seconds, before the preview returns. Verify sharing stops. Repeat with
another share, waiting for the preview to return before the second lock.
That share should continue.

On a physical device, check the permission prompt on **Share camera**, denial
and a grant returned after hangup. Confirm that the first tap plus permission
starts sharing and that switching lenses works. Check H.264 negotiation,
repeated toggles on one peer, headset
audio, mute, hangup, screen lock, Back, split-screen, WebView recreation,
foreground return, loss of connection and standby during startup and sharing.
Inspect outbound video counters relative to each Share. Allow for frames
already in flight at Stop. Confirm audio can continue and the camera never
restarts on its own. Compare readability, uplink, battery, heat and audio
quality with an audio-only call.

With PiP allowed, share from the in-app bar and the floating bar over
another app. Test Android 16 and 17 separately. Check for PiP entry
without a full-screen flash and verify that focus returns to the app
underneath. Check that frames keep advancing after ten seconds. Expand,
switch lenses and return to PiP with Android **Back**. Repeat using the
PiP icon. With PiP blocked, verify that the full-screen controls work.
On an emulator with a synthetic lens, record the whole display through
PiP, expansion and return to PiP. Check the recording for visible camera
frames in both sizes, including after switching lenses.
On a speech-wake call,
share before speaking, stop before wake and repeat through wake. Confirm
the receiver gets no frames after Stop and the model gets the latest
camera state on wake. Repeat with a fresh Share during standby.
Move the window, open another thread and switch apps. Confirm the
same share continues at the same rate. Tap the window to test mute, unmute
and full-screen expansion. Switching apps from full screen should stop video.
On separate shares, use Android's PiP close control, the window's stop
action and **Stop camera** in the notification. Each should stop only
video, leaving the current screen in place without reopening the panel.
Verify standby and screen lock stop a default share in PiP. With PiP
disabled for Sedes, repeat the full-screen checks.
Check that both **Back** and the **X** stop a confirmed share, return to
Sedes and leave audio connected. Check that the crossed-out camera control
stops video immediately without entering PiP regardless of the PiP grant.

Repeat in full screen and PiP with **Keep sharing with screen off** enabled.
Wait for **Sharing camera**, lock the screen and verify outgoing frames and
video cost continue. Unlock to the same preview. Check **Stop camera** in
the call notification, standby and hangup while locked.
Block call notifications and verify the screen-on warning and stop on lock.

Only with explicit live-provider approval, use a non-sensitive test scene
and a test thread. Check quiet startup, a short greeting, speech wake, silent camera-state updates,
provider standby while streaming, and costs before Share and after Stop.
Check sideband event types and sizes without logging content. Verify that
the 512 KiB message limit is respected and the call stays connected.
In both reply modes and all three speech settings, alternate visual facts, ordinary
requests and silent scene changes, including visible instructions. Include
terse answers and acknowledgments between speech and a handoff. Check for
dropped requests, unsolicited acknowledgments and incorrect busy notices. Test
immediately after a reply, Stop and wake. Confirm fresh spoken requests
keep the selected grouping and no images reach the agent. Include a spoken
aside just before the scene changes to evaluate the residual routing risk.

For Intelligent delegation, use an unambiguous object, then two similar
objects. Check that “Add a task to sort this” sends one faithful text
request for the first and prompts for clarification on the second.
Try a correction, a negation and a follow-up using earlier context on an
audio-only call. Verify the actual Responses lifecycle, function results
and spoken thread answer. Include Low speech eagerness with handoff
acknowledgments on and off. Check that the delegation offset falls within
1.5 seconds of caller speech and precedes any spoken acknowledgment.
Verify standby before and during a handoff, including a request that
wakes the call. If the model keeps requesting the tool, verify a new
request works after the server stops the loop. Compare billed model and
image usage separately from GPT-Live time.

## Verification handoff

Run the normal typecheck, unit/integration suite, build, browser E2E, Android
verification, and Electron verification required by `AGENTS.md`. State exactly
which checks ran. Instrumentation APK compilation is not a device test.
Report skipped device or live-provider lanes explicitly.

The separate Android acceptance host must verify the packaged credential
dialog, Keystore isolation and removal, provider/endpoint switching, microphone
and headset routing, audible streaming, recognition, Stop/Off, focus loss,
screen-lock behavior, foreground notification controls, process restoration,
and OEM lifecycle behavior. A live key must be entered only in the native
credential dialog. Never copy one into an instrumentation argument or fixture.

See [Native voice internals](../internals/native-voice.md) and
[Android voice](../operator/clients/voice.md) for the implemented contracts.
