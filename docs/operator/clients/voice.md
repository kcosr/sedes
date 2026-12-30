# Android voice

Android's native voice service speaks Sedes notifications and sends recognized
text directly to a thread. It owns its network connections, audio playback,
microphone capture, and input recovery while the WebView displays settings and
controls. Browser clients do not show the Voice page. Electron has a separate
[app-session voice implementation](electron.md#voice) for OpenAI or your own speech server;
the Android service, headset routing, and saved-recording recovery described
below do not apply to Electron.

Speech connects directly to OpenAI through Realtime transcription and streamed
HTTP speech. For local Parakeet transcription and Kokoro speech, use the
[OpenAI-Compatible Speech Server](https://github.com/kcosr/openai-speech-server).
Model setup and server operation are documented in that repository.

## GPT-Live calls on Android and Electron

Set `SEDES_OPENAI_LIVE_API_KEY_FILE` on the Sedes server to the absolute path
of a private file containing an OpenAI project key with GPT-Live-1.2 access. Make
the file readable by the account running Sedes and restart the server. The
server uses the key to create and control calls. The Android and Electron apps
send microphone audio and receive spoken replies directly over WebRTC with
OpenAI. Both the server and device need connectivity to OpenAI.

Choose **Realtime** under **Audio mode**. The waveform button in the **Voice
bar** starts a **GPT call**. The handset starts a call with this device's
**Default thread**, which must be available and able to accept user turns.
While connected, the bar identifies the destination and offers a microphone
button and a red hangup handset. End the call to choose another destination.

Open the Voice sheet to choose this device’s default thread and adjust
call volume. Android also offers **Audio routing**. Electron offers
**Microphone**. Open [**Settings → Voice → New call defaults**](../../user/settings.md#voice)
to choose startup, voice, tone, model, reasoning effort, thread handoffs,
spoken replies and timeouts. These choices apply to future calls on all
your devices connected to this server.

**Call startup** applies to both GPT and default thread calls.

- **Start quietly** (default) starts GPT-Live immediately and asks it to
  skip the greeting. You can show it something before asking a question.
- **Greet me** starts immediately and asks GPT-Live for a brief hello.
  The model can vary or skip the [greeting](https://developers.openai.com/api/docs/guides/live-conversations#greet-before-the-caller-speaks).
- **Wait for my voice** keeps GPT-Live asleep until it detects microphone
  speech. This choice also offers **Standby** for later pauses. Switching
  startup modes preserves the saved standby preference and delay.

Starting a call or showing the camera sends no message to a thread.
**Disconnect after inactivity** applies to all three choices.

Choose **Call voice** to select a
[built-in GPT-Live voice](https://developers.openai.com/api/docs/guides/live-conversations#voice-options).
New and existing accounts start with Marin. The server uses your saved voice
when starting a GPT or default thread call. Changing it during a call leaves
that call and your device’s **Speak** voice unchanged.

Choose **Conversational tone** for new GPT and default thread calls.
**Direct** (default) keeps the original style. **Warm** uses relaxed,
friendly phrasing. **Upbeat** adds energy and allows occasional light
humor when appropriate. Each tone asks GPT-Live to keep replies brief,
including when relaying answers and updates. Changing tone leaves active
calls, written thread replies and **Speak** playback unchanged.

Choose **Speech eagerness** to
control when GPT-Live starts replying during a pause. **Low** gives you more
time to finish, **Medium** is the default, and **High** encourages earlier
replies. This account setting applies to new GPT and default-thread calls
on Android and Electron. It leaves playback speed unchanged.

A GPT call uses OpenAI's Responses backend and can search the web for current
information. You can start it with no default thread. Under **Settings → Voice
→ New call defaults**, choose **GPT call model**. GPT-6 Luna is the default. You
can also choose GPT-6 Sol, GPT-6.1 Terra, or GPT-6.2 Sol. **GPT call reasoning
effort** offers **Model default**, **Low**, **Medium**, **High**, and **Extra
high** for every model. GPT-6 Luna, GPT-6 Sol, and GPT-6.1 Terra also offer
**None**. Switching models resets an unavailable effort to **Model default**.
The project key needs access to the selected model. GPT calls also require
web search. Your account shares both settings across Android and Electron
on this server. Changes apply to new GPT calls and new default thread calls
using **Intelligent delegation**.

Under **Settings → Voice → Realtime calls**, drag **Call volume** or tap
the percentage to enter a whole number from 0 to 200. The Realtime quick
sheet labels the same slider **Voice volume**. This changes the volume
of GPT and default thread replies on this device, including during a call.
100% is the original level. Higher values can distort speech. At 0% the
call stays connected and your microphone keeps its current mute setting.
**Playback → Voice volume** controls ordinary speech playback.
**Recording → Cue volume** controls tones.

Android starts either call from the visible app, then continues it through
the foreground voice service when the app moves to the background.
Choose **Audio routing** under **Realtime calls** before starting a call.
Changes take effect on the next call on this device.

- **Automatic** (default) prefers a wired, USB, or call-capable Bluetooth
  device and uses the loudspeaker when none can carry the call. Android
  rechecks the route on device changes or Bluetooth link loss.
- **Media output + phone mic** uses Android's media output for replies
  and tones. Select the speaker or headphones in Android's media controls.
  Speak near the phone, even if the headset has a microphone. The call
  ends if Android warns that audio could move to the loudspeaker on disconnect
  or Sedes cannot verify the phone microphone. If the assistant hears itself,
  lower the volume or try headphones.

These calls work independently of **Interrupt spoken replies** and the Android
dictation microphone selection.

When another app asks Android to lower the volume, the Realtime call stays
connected and replies get quieter. The microphone stays live unless muted,
so a loud prompt can reach the call. If the other app needs silence, Sedes
temporarily mutes both the microphone and speaker. When audio focus returns,
the call uses your current mute setting. Speech during that gap is not replayed.
Video sharing and the inactivity timer continue. A permanent loss of audio
focus ends the call.

With **Headset controls** enabled, an Android headset-hook or Play/Pause press
ends a connected Realtime call, including in standby.
Android uses the **Recording cues** and **Cue volume** settings at the start of
each call. The rising two-note start tone plays on the call route before the
microphone opens. On a normal hangup, the falling two-note tone plays after
call audio stops and before Android releases the route and audio focus.
The Android call notification also offers mute and end controls when
notifications are allowed. The same signed-in identity can have one connecting
or active call on this server across its devices.

On Android, **Video support** under **Settings → Voice → Realtime calls** is off by default. Turning it on allows a new GPT or
default thread call to negotiate a [WebRTC camera track](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live#share-video).
It leaves the camera closed. **Share camera** requires a connected call
and a compatible H.264 sender. Changing the setting during a call affects
the next call. Electron continues to use audio only.

1. Tap **Share camera** in Sedes or on the floating bar. Allow camera
   access if prompted. Video starts as soon as the camera is ready.
   That tap authorizes sharing, including before you speak or during standby.
2. With picture-in-picture enabled, a small camera window opens over
   your current app. If picture-in-picture is unavailable, the camera
   opens full screen. Android screenshots, whole-screen recordings and
   screen shares can include the camera preview in either view.
3. Tap the window to mute, unmute, stop video or expand. Mute leaves
   the camera on. Expand to switch lenses. **Back** or the top-right
   picture-in-picture button returns a live share to the small window.
   **Back** during startup or with picture-in-picture disabled stops video.

With **Wait for my voice**, GPT-Live can receive video while waiting for
speech. [Only microphone speech wakes the model](https://developers.openai.com/api/docs/guides/live-conversations#configure-standby).
It may see the last frame from before wake. Keep the subject in view while
asking about it.

Closing the floating window, stopping video there or using **Stop camera**
in the call notification keeps you on your current screen with the call
connected. In full screen, tap the crossed-out video camera to stop
sharing immediately. The microphone button
controls mute. The red phone button ends the entire call.

Switching apps from full screen stops video. Entering standby stops any
existing share at the next heartbeat. Tap **Share camera** again to
start a new share, even while in standby. Returning to the app or
waking the call never restarts a stopped share.

Locking the screen normally stops video, even in picture-in-picture.
To keep an existing share running, enable **Keep sharing with screen off**
below **Video support** before the call. It starts off on each Android device.
Allow call notifications, share the camera and wait for **Sharing camera**
before locking. The panel tells you to keep the screen on if Android
cannot enable this option. Camera startup always requires
the screen to stay on. If Android reports
that call notifications were blocked during a screen-off share, or if the
preview cannot return after unlock, sharing stops. Time with the screen off
counts toward the same video estimate. After unlocking, wait for the Sedes
preview to return before locking again. Locking again before it returns
stops camera sharing.

On GPT calls and default thread calls using **Intelligent delegation**,
the selected GPT model may use
[up to eight sampled frames per delegation](https://developers.openai.com/api/docs/guides/live-delegation#add-images-and-visual-context),
including recently buffered images just after sharing stops. Previous views
can remain in the call's context. The thread agent receives text only.
Ask GPT-Live to read, count or describe what it sees. With either transcript
option, say any details you want to send to your agent aloud.

From the first Share request through hangup, a default thread handoff
needs fresh caller speech with no detected intervening GPT-Live reply.
The server checks speech at the handoff or within the preceding 1.5 seconds.
It cannot tell what triggered the handoff. A change in the scene just after
you speak could still cause a message. **All speech since last delegation**
can include earlier remarks and visual questions in a qualifying handoff.

The Voice bar shows **Call active** when the call connects. It shows
**Sharing camera** while sending video. The bar shows **Call standby** when
GPT-Live reports a pause after the standby interval without an input or output
transcript.
Speak to resume in the same call. A resume event or a new transcript returns
the label to **Call active**. If the microphone is muted, unmute it and then
speak. The call device updates its label on the next heartbeat, and other
devices update on their next status check. Standby keeps the mute and hangup
controls available.

The calling device shows an estimated US dollar amount while connected.
**Show call cost** is on by default. Change it in
**Settings → Voice → Realtime calls**. Hiding the amount stops display
updates. Turning it back on shows the estimate for the entire call.
Tap the amount to see active and standby time at the [GPT-Live-1.2 rates](https://developers.openai.com/api/docs/pricing#live-session-duration)
of 5¢ and 2¢ per minute respectively. Sharing adds 2¢ per active minute,
for 7¢ per minute in full screen or picture-in-picture. The estimate
counts standby separately, even while a camera is attached.
Muting alone keeps the active rate.
The device uses local connected time and switches rates when a heartbeat
reports a change. Billing can differ, especially for short calls. OpenAI
[credits the initial 15 seconds against running time](https://developers.openai.com/api/docs/guides/voice-latency-cost).
The estimate excludes initialization and separate model, image input and tool charges,
including the model and frames used by Intelligent delegation.

In **Settings → Voice → New call defaults**, select **Wait for my voice** and
use **Standby** to allow GPT-Live to
pause in the same call. **Standby after** accepts 5–60 whole seconds and defaults
to 60. Turning Standby off keeps the saved interval and GPT-Live continues
inference after the first speech until the call ends. The account setting is
shared by Android and Electron on this server and applies to new calls.

While Realtime is selected, the device pauses ordinary dictation, automatic
listening, and speech playback. Each call starts a fresh GPT-Live session.
On a default-thread call, Sedes uses the caller's current speech to form the
request and the thread retains its usual history and tools. A GPT call keeps
its own conversation and handles requests through the configured GPT model.

Turn on **Answer casual questions in the call** under **Settings → Voice →
New call defaults** to let GPT-Live answer casual questions that need no thread
context, tools, current information, or actions. Explicit handoffs and
follow-ups to delegated work go to the default thread. The setting defaults
off, works with both **Spoken replies** modes, and applies to new default-thread
calls on Android and Electron for your account on this server.

Under **Settings → Voice → New call defaults**, choose **Speech sent to thread**.
**Latest utterance** is the default. A pause longer than one second starts a
new group of words, even with **Speech eagerness** set to **Low**. Only the
last group goes to the thread. If the handoff comes more than 1.5 seconds
after that group ends, Sedes may ask you to repeat the request.
To keep words across longer pauses, choose **All speech since last delegation**.
This sends your words since the start of the call or the last handoff,
including asides and casual questions GPT-Live already answered.

**Intelligent delegation** uses the selected GPT call model and reasoning
effort to prepare one self-contained text request. The model can ask for
clarification. It can resolve references from earlier conversation and
shared video, and it can get details wrong. It has one function to propose
a message to the default thread. Sedes chooses the thread at call start and
checks for fresh, unanswered speech on every handoff, including audio-only
calls. The message can go directly to the thread without a confirmation
step. Review the thread before repeating an uncertain request.
OpenAI bills the relay separately. Choose either transcript option to skip
that step. Both spoken reply modes work with all three choices.

The setting belongs to your signed-in account on this Sedes
server and applies to new Android and Electron calls.

Set **Disconnect after inactivity** in the same section to 1–60 minutes. The
default is five minutes. Your account shares the setting across devices on
this server, and new calls use the value saved when they start. The timer
starts when the call connects. Fresh user or GPT-Live transcription resets
it. The timer continues through standby, noise wakes, and silent audio.
On a default-thread call, a request gets up to two additional minutes while
the model prepares a handoff, the thread works on its reply or GPT-Live
waits to speak it. If the call ends, the thread can finish its work
independently. The Voice bar shows **Call ended due to inactivity** after
the device confirms the
timeout. Android uses the falling hangup cue on the call route if
**Recording cues** are enabled and the app still has audio focus.

In **Settings → Voice → New call defaults**, choose **Spoken replies** for calls
to the default thread. The choice applies to new Android and Electron calls
for your account on this server. Requests start a turn when the default thread
is idle. When it is busy, Sedes follows the thread's saved Steer or Queue
preference and the backend's available delivery modes.

- **Automatic replies** is the default. Sedes accepts one outstanding request
  at a time and GPT-Live acknowledges a queued or steering request. When the
  turn that handled the request finishes, Sedes sends the final reply to
  GPT-Live for speech.
- **Agent tool replies** allows up to eight outstanding requests. Enable both
  **List pending voice requests** and **Submit voice result** under **Client
  controls** in the default thread's **Agent tools**. Sedes sends successful
  handoffs as quiet context updates. The agent can list its pending requests
  and send a spoken result for one request or a shared result for several,
  including from a later turn. Turn completion leaves pending requests open.
  Turn on **Acknowledge handoffs** to let GPT-Live acknowledge a request as it
  starts handing it off. GPT-Live chooses the wording. The switch defaults
  off and applies to new calls on all your devices on this server.
  If the required tools become unavailable, Sedes ends the call.

Sedes sends up to 500 tokens per spoken result from the default thread. A
result that arrives during standby may wait for speech to wake the session.
The thread still shows its work, progress, and approval controls. Accepted
work can finish in the thread after the call ends.

### Spoken updates from agents

To hear a proactive notice, grant **Send voice update** under **Client
controls** in the sending thread's **Agent tools**. For example, ask a build
agent to tell you when the build finishes. Any thread with the grant can send
to your current default-thread call on this server. The call's default thread
still receives your spoken requests. Updates work with either reply mode,
including when there are no pending requests.

The agent can send an update after GPT-Live wakes and while inference remains
active. After standby, the tool waits for GPT-Live to report a resume, even
if the Voice bar already shows **Call active**. Speak to resume or turn
**Standby** off for a future call. Sedes asks GPT-Live to relay each notice in
its own words. The tool's receipt confirms GPT-Live accepted the text and the
speech instruction. A spoken update resets the inactivity timer when GPT-Live
produces a transcript for it.

## Agent controls

Enable the **Client controls** group in a thread's Agent tools settings to let
its agent inspect basic voice settings, change the mode/default thread,
finish an interaction without follow-up listening, or switch to another thread.
The current device is the client that started the turn. Steering from a second
device does not transfer ownership. The agent targets another listed client only
when you explicitly request it.

Registration also works when server pairing is disabled and remains connected
while Audio mode is Off. General voice preferences stay on the Android device;
the default thread stays with the selected Sedes connection and user.
Enabling voice through an agent cannot grant Android permissions or supply
missing speech configuration; the result reports any local step still needed.

An end-interaction or thread switch waits for the turn to complete and the reply
to finish playing.
Switching can request one listen even with Auto-listen disabled, but it does not
turn voice on or change the default/pin. Recording preferences, including **Keep
listening by default**, still apply. If another reply is playing, that explicit
listen waits for it to finish. The requested thread is checked for ordinary
input readiness before the start cue, after the cue, and before the microphone
opens. A valid foreground destination can still open when recording is blocked.

While Android is in the background, a switch with `listen: true` can start
recognition on the requested thread if the native voice session is already ready.
It leaves the screen alone, even if you reopen the app before the request runs.
A request accepted in the foreground also becomes voice-only if the app goes
into the background while it waits; returning to the app never restores its
navigation. A background switch without listening does nothing. Manual actions
and closed or replaced control connections supersede pending actions. Losing
only the notification connection releases a wait for playback that can no
longer arrive. A superseded source reply cancels its pending switch instead of
starting another listen. Actions have a 24-hour turn-completion limit and a
separate one-hour reply-playback limit after completion. Browser clients support
navigation and report voice controls as unavailable.
Retrying the client-control connection keeps a healthy notification connection,
its policy, and current speech intact. A late acceptance of a cancelled or
timed-out request is cancelled explicitly so it cannot reserve another listen.

With **Replay turn reply** ticked in the same group, the agent can queue an
ended turn's reply on the current device, as if you had tapped that turn's
**Play response aloud**. Unless you name a thread or turn, it replays the
agent's own previous reply in this thread; ask for another thread to hear its
latest reply, or for a specific earlier turn. Threads that enabled Client
controls before this tool existed get it only when you tick it. The request runs at once rather than after
the agent's turn, so the replay plays before that turn's own completion notice.
It joins the voice queue like any replay and never opens the thread. With
**Auto-listen** on, it can listen afterward for a new message to that thread;
the agent's turn keeps its normal follow-up listen. The agent
learns whether the reply is playing, queued, or already queued. While Audio
mode is Off, or voice is not ready, for example because the session needs
**Resume** or speech setup is incomplete, nothing is queued and the agent is
told which; this tool cannot turn voice on. A reply with nothing to speak or a
full queue is reported as a failure. Browser clients report voice
as unsupported.

### Open links on Android

In **Agent tools → Client controls**, enable **Open link** on a trusted thread.
Existing grants stay unchanged. Ask “Find this product and open it” to let the
agent hand an HTTPS link to Android immediately, even with Audio mode Off.
Android uses your usual browser, an app associated with that site, or a chooser.
Ask “Show me the link” for a clickable reply instead.

Only the device that started the turn can open the link. A later Steer from
another device keeps that original target. Keep the phone unlocked. With
Sedes in front, its main window must have focus.

To open links while using another app, grant Sedes **Display over other
apps** in Android settings. This is the same access used by the
[floating voice bar](#android-floating-voice-bar). It stays in effect even
if you hide or remove the bar. Existing **Open link** grants work in the
background with this access. Revoke the Android access to limit links to
the foreground, or disable **Open link** for the thread to stop both.

Sedes must still be connected. A full-screen camera or another active
Sedes panel blocks background opening. If Android suspends Sedes or the
phone's clock is ahead of the server, the link can expire. The request
never waits for you to return.

If the agent sends several links at once, Android tries only the first,
even if it fails. After a successful handoff, Sedes skips another background
link from the same turn, including a Steer. Start a new turn to open the
next link without returning to Sedes. Browser and Electron clients report
this action as unsupported. Even after a successful handoff, Android can
block the launch without telling Sedes. Use the link in chat if nothing
opens. The agent cannot see whether the page loaded.

The grant allows the agent to send a URL to another app without a Sedes
confirmation tap. A provider may still require approval. For example, Codex's
default approval mode asks before using this MCP tool. The agent is instructed
to open links only at your request, but untrusted web content could mislead it
into sending private data in a URL or triggering an action in another app.
Grant it only where you accept that risk. Leaving Sedes for a link can also
cancel pending thread navigation.

## Configure a session

1. Pair the Android app with Sedes as described in [Android](android.md).
2. In **Settings → Voice → Speech provider**, choose **OpenAI** or **Own speech server**.
   OpenAI uses its hosted API; the server option uses an HTTP or HTTPS
   API base you supply, including `/v1`. The speech endpoint is separate from
   Sedes and is not inferred from the Sedes connection.
3. Save the provider key or server token in the native credential dialog.
   Models and voices load automatically. Choose the models and voice, then
   select **Input** or **Speak** and grant microphone access. Enable
   notifications for visible service controls. The initial mode is Off.
4. In **Settings → Notifications**, enable notifications and choose each event's
   Voice action. These are server-side settings for the current user. Voice
   preferences are local to the Android device and survive switching Sedes
   connections, including changing between LAN and Tailscale addresses.
   Default thread selections, active work, and recording recovery remain scoped
   to the exact connection profile, server address, and authenticated identity.

For USB development, reverse the speech server's port as well as Sedes's port with
`adb reverse tcp:PORT tcp:PORT`. No example private endpoint is built into Sedes.
The server API base may include a reverse-proxy path, such as
`https://voice.example/speech/v1`. HTTP speech requests and the transcription
WebSocket stay under that base. Query strings, fragments, and embedded
credentials are not accepted.

Direct OpenAI access requires outbound TCP 443 to `api.openai.com`, including
HTTPS requests to `/v1/models` and `/v1/audio/speech` and a secure WebSocket
upgrade at `/v1/realtime?intent=transcription`. Proxies must allow that upgrade
and the ongoing bidirectional connection. This implementation uses no UDP,
WebRTC, STUN, or TURN media transport.

HTTPS speech servers may use a private certificate authority installed in Android's
user certificate store. That trust is app-wide: the app also accepts such a CA
for its Sedes connections, which carry the paired credential. See
[Android HTTPS connections](android.md#connect-through-a-private-https-boundary).

The OpenAI preset starts with `gpt-live-transcribe`, `gpt-4o-mini-tts`, and
`coral`. Hosted recognition accepts exactly `gpt-live-transcribe`, `gpt-transcribe`,
`gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, and `whisper-1`; dated or custom
recognition IDs are unsupported. The catalog supplies availability hints and
maintained voice/control metadata. Your speech server publishes available models,
voices, controls, and required per-model Realtime limits at `/audio/capabilities`.
Upgrade it to a version publishing the `realtime` capability object before using
this client. Each recording and recognition retry reads fresh server limits;
the saved picker catalog cannot authorize capture. Failed or incompatible
capabilities report an error without starting the microphone.

The app keeps the last successful model and voice catalog on this device and
refreshes it in the background at startup and after speech configuration changes.
Opening Voice settings or enabling voice also refreshes missing or stale choices.
Use **Refresh** to pick up changes made on the server immediately. A temporary
refresh failure keeps the saved list available; changing the endpoint or
credential invalidates it. Discovery never changes the selected model or voice
and does not start recording.

Recognition model, Speech model, and Speech voice open searchable pickers; choosing
an option saves it immediately. On touch screens the options open in a scrollable
sheet. Choose **Custom…** to type an ID, then **Save**; **Cancel** leaves the saved
choice unchanged. Voice choices follow the selected speech model.

Speech credentials are stored only on this Android device, encrypted with an
Android Keystore-protected key and excluded from backups. The credential dialog
can save, test, or remove a key without returning it to the WebView. Each key is
bound to its provider and API endpoint. Switching Sedes connections preserves
that credential; switching speech providers or endpoints requires a credential
for that destination. Removing a Sedes server profile preserves device voice
preferences and speech credentials. Remove a speech credential explicitly in
the native credential dialog.

Android preference versions 9 through 14 upgrade to version 15 and preserve
device playback defaults. To replace an enabled recipient direct-reply switch,
set a **Full replies** override on the recipient thread. Installations upgrading
from before version 9 must reconfigure voice and their default thread. Separately
stored device speech keys remain available for their provider and endpoint.
Current saved dictation (manifest version 2) also remains available. Restore the
matching speech endpoint and model before retrying saved audio when needed.
Earlier per-connection preferences and profile-bound speech credentials are not
imported; obsolete profile-bound keys are deleted during initialization. Older
recording manifests remain unavailable until discarded, with their files retained.

The app opens without waiting for voice. While voice connects, **Settings →
Voice** shows "Connecting voice to this server…". If voice cannot connect, the
page shows the error and **Retry voice connection**. The app also retries on
its own, from 2 seconds doubling to 60 while visible, and immediately when it
resumes, becomes visible, or comes back online. Messages sent from the composer
before voice connects carry no client-origin metadata.

The status line under **Audio mode** in Voice settings reports the
first unmet requirement: the Sedes connection, voice Off, microphone
permission, speech configuration and a credential, a service start that needs
**Resume voice**, then the notification stream. **Connecting to Sedes
notifications…** appears until the server sends notification policy. **Sedes
notifications are unavailable. Explicit recording still works.** appears after
a failed stream attempt; voice keeps retrying. **Voice is ready.** requires all
of them.

| Mode | Completion | Other selected events | Explicit microphone |
| --- | --- | --- | --- |
| Off | Disabled | Disabled | Select Input or Speak first |
| Input | Silent, may listen if this thread is on screen | Silent, no follow-up | Available |
| Speak | Reads the selected content; may listen afterward | Reads the selected content | Available |

The quick sheet and Voice settings both offer **Off**, **Input**, **Speak**, and **Realtime**. In Speak, **Announce events** reads the event and thread description. **Read aloud** chooses None, Messages, or Summaries. Select None with announcements on to hear just event announcements. Changes apply to queued and future speech. Switching to Input stops automatic speech.

On Android you can change modes in the app, on the home screen widget or
on the floating bar. Selecting a mode alone never starts a recording or call.

- **Input ↔ Speak** keeps the current recording and Hands-free session.
  Selecting Input also stops playback and clears queued manual replays.
- **Off** or **Realtime** stops speech and Hands-free and cancels an unsent
  ordinary recording. Keep listening audio remains available as saved
  dictation. If you tapped **Send** and transcription is still running, look
  in saved dictation to finish sending it later. A message already submitted
  can still arrive, even if it was waiting for the device to reconnect.
- Leaving **Realtime** ends the call and any camera sharing. To switch to
  Input or Speak, Sedes checks speech setup and microphone permission before
  ending the call. If Android then refuses to start the microphone service,
  the mode stays Realtime and the call remains ended.

For background summaries, select **Summaries**, enable voice for **Summary published**, and route **Turn completed** to a thread instructed to publish summaries. With announcements on, the device may announce both events. With announcements off, it reads the text the summarizer selects. If the summarizer explicitly chooses the original, the device reads up to 16 KiB of UTF-8 from the source reply. Replies with many escaped characters can reach the 32 KiB JSON-string limit sooner. A shortened reading ends in an ellipsis. The transcript keeps the original without adding a Summary toggle. A completed source turn never waits for its recipient. An unanswered notification produces no fallback speech. A summary can also play for the latest settled failed turn. Newer activity or an unavailable source prevents automatic playback. When a summary is spoken and the source is still current, **Speak then listen** and **Auto-listen** can open the microphone after playback.

The thread playback menus appear on Android and Electron in Input or Speak mode. To hear regular replies from your summarizer while using Summaries elsewhere, open **Voice playback** from the summarizer’s thread header or sidebar menu. Choose **Override for thread → Full replies** and turn **Announce events** off. With notifications enabled and the device in Speak mode, completed answers play even when the global **Turn completed → Voice** action is Off. A full reply uses the final answer, falling back to unclassified text. **Summaries** can likewise speak published summaries for the source thread. An override that enables speech on an otherwise disabled event never starts the microphone. Other event types retain their configured Voice actions. The recipient’s own notification-triggered work still honors **Allow voice for the recipient’s reply**.

Choose **Use default** to restore device preferences for one thread. **Settings → Voice → Threads & sending → Reset thread overrides…** clears all your thread overrides across devices, including the ones that silence new delegated threads. Voice settings and the Quick settings voice switch stay available on these clients in Off mode. Manual playback still reads the reply variant you selected.

### Early reply playback

In **Settings → Voice → Playback**, select **Read aloud → Messages** to
show **Early reply playback**. This preference belongs to the device and defaults
to **Off**. Codex can identify a progress update or final answer as soon as it
starts writing the message. To hear progress, set **Voice: Turn progress** to **Speak**
in Notifications. If Codex supplies the label later, ordinary playback starts
when the progress update or turn finishes. Partial answers use their existing
notification when the message finishes.

| Choice | When the device can start the next group of message text |
| --- | --- |
| Off | When the progress update or turn finishes. |
| Responsive | At a sentence ending, once at least **6 words** are ready. |
| Balanced | At a sentence ending, once at least **15 words** are ready. |
| Natural | At a paragraph break, once at least **15 words** are ready. In a paragraph that has reached **60 words**, any sentence ending also qualifies. |

The word minimum applies to each new group. When several sentences are ready,
the device takes as many as it can through a qualifying ending, within the
device and speech provider’s request limits. If a qualifying group exceeds a
limit, the device divides it into requests, preferring whole sentences. The
60-word count in Natural carries across requests until the next paragraph.

For example, “It passed. The tests are green.” supplies six words. Responsive
can speak both sentences together. Balanced and Natural wait for more text.
When the full message arrives, all three modes read the remaining words together,
within the request limit. “Yes. This is a test.” plays as one request, and a reply
consisting only of “Yes.” plays once. If early delivery stops before the full
message arrives, the device holds any group below the mode’s word minimum and
reads it with the rest of the message at completion.

An eligible plain-prose opening can play early. Markdown such as links, code,
and lists moves the remaining text to playback when the message finishes. The
queue gives each progress update and the final answer a separate position. **Next** skips
the whole current message, including any sentences still arriving. Skipping a
progress update leaves later progress updates and the final answer eligible.
During ordinary playback, **Stop** also clears queued playback and **Record**
replaces playback with a recording for the spoken thread. Each action discards buffered audio and later text for that reply,
including its completion and automatic listening. This decision survives a
voice-stream reconnect within the same signed-in session and running app.
Between sentences, the microphone stays closed. If a reply yields its
queue position, the device can play another notification and return to the
remaining text when the progress update or turn finishes.

With **Announce events** and **Read aloud → Messages**, the first eligible segment lets the device start the preamble
as soon as the message reaches the speaker. It says “Agent progress” or
“Agent finished,” then the thread title. The preamble can play while the device
waits for enough body words. Later sentences continue directly.
If another item speaks before a reply resumes, the device reintroduces the
reply before reading the remaining text. “Agent finished” can introduce a final
answer while the agent is still writing. Automatic listening and deferred
thread actions still wait for turn settlement and playback. An interrupted or
revised turn can change words you already heard. Turning Early reply playback Off
during a reply returns its remaining eligible text to completion playback.

[Park when done and Settle when done](../../user/organize-work.md#park-quiet-work)
leave progress and final playback unchanged during the turn. Use **Voice playback**
in the thread menu to mute speech immediately. Once the thread moves to Parked,
devices skip outstanding automatic progress from that thread. Partial answers,
requests for input or approval and explicit playback follow their usual settings.
If you selected **Provisional**
in the completion’s **Response text**, ordinary completion playback reads that
section before the final answer. When the final answer has already played
early, its remaining selected sections may follow it.

### Interrupt spoken replies

On Android, open the voice bar in **Speak** and turn on **Interrupt spoken replies**.
The same switch is in **Settings → Voice → Recording**. It starts off and applies to this
device across connections. Start Voice from the visible app with microphone
permission. The active voice service can also listen during replies when you
put the phone down or lock it.

When the bar and Android notification show **Speaking · Listening**, you can talk over the reply.
The volume drops briefly and a dot appears on the microphone. If the sound
stops, the volume returns and the dot disappears. If speech continues,
playback stops and the dot stays on as recording begins. There is
no recording start tone. Speak a short phrase, since a single brief word may
let playback return to normal volume.
Other queued replies keep their order. Interrupting a progress update stops
its audio while the agent keeps working.

Your interruption goes to the thread you hear by default. To reply in a
different chat, open it and tap **Target this thread** while **Speaking · Listening** is
visible. Playback continues. Wait for the bar to show the new thread before
you speak. The choice survives pauses in the same streamed reply and
also applies to **Record reply** during that playback.
The next queued reply starts with its own thread. Browsing alone never
redirects an interruption.

- Monitoring starts with the next eligible spoken reply, including early
  playback, progress, partial answers, final answers and spoken summaries.
  Announcement-only notices, tones, replays and gaps between replies leave
  the mic off. Turn the switch off to stop monitoring. Once a recording
  starts, use the usual recording controls to cancel or send it.
- The detector keeps up to one second of recent microphone audio in memory.
  Sedes checks the destination before passing confirmed speech, including
  its opening words, to the configured transcription service. Nearby speech
  or loud echo can trigger a reply. If the thread refuses input or setup
  outlasts the five-second buffer, the words are discarded. Turn off
  **Auto-send after silence** to require a manual Send.
- An interruption sends speech alone. Existing drafts and attachments stay
  in the composer. A busy thread uses Queue unless **Follow composer mode**
  is on. With it on, Sedes uses that thread's selected mode and checks for a
  current Steer target. An unavailable preference or target falls back to
  Queue. An idle thread receives a new message.
- **Auto-listen** controls ordinary follow-ups. A [Hands-free](#hands-free)
  session remembers where to listen next, even if you interrupt a reply
  from another thread.
- On Android 12 or later, choose **Settings → Voice → Recording → Microphone**.
  The choice also applies to ordinary dictation. Realtime calls use their
  own communication route.

| Playback | Microphone for interruptions |
| --- | --- |
| Phone speaker | Built-in phone mic |
| Bluetooth speaker without a call profile | **System default** uses the phone mic and keeps Bluetooth media playback. Stay near the phone when speaking. |
| Bluetooth headset | **System default** uses the matching headset mic on Android 13 and later. On Android 12, select the headset explicitly. Call audio may reduce playback quality. |
| Bluetooth headphones with the phone mic | Choose the **Built-in** input to keep Bluetooth media playback and speak into the phone. |

Android must confirm the selected devices. With several connected devices
or an unclear headset identity, choose the microphone explicitly. If the bar
only says **Speaking**, use **Record reply** or, in Hands-free, **Listen now**.
Sedes waits up to 30 seconds before retrying a failed route. Losing the
route or microphone access ends monitoring.

### Listening after a reply

When a thread agent creates a draft with `thread.create`, Sedes sets **Read aloud**
to **None** and turns **Announce events** off for that thread. This override
applies across Android and Electron until you change or reset it. It leaves
manual playback and Input mode's foreground Auto-listen available.

When another agent [requests a result](../../user/provider-features.md#delegate-work-to-another-thread),
the turn that consumes that request skips automatic speech, announcements,
summary playback and auto-listen. You can still play the reply manually.
Spoken announcements for questions and approvals follow the thread's playback
settings. Scripts and summary generation continue as configured.
The caller's reply follows its own settings. A one-way handoff with
`callback: false` follows the receiving thread's current playback settings.

Automatic recognition requires **Speak then listen**, **Auto-listen**, and a
still-current eligible target. Progress, partial answers, approvals, blocking
input, and nonblocking questions are speak-only when Speak is enabled. They
never answer a structured form with free text.

In **Input**, only a completion in the thread on screen can trigger Auto-listen.
Keep that thread visible until the microphone opens. Switching threads or apps,
minimizing the window, or locking the phone drops the pending request. Returning to the
thread won't start an old request. A recording already listening keeps its
destination. If Android receives a blank transcript, a silent Auto-listen
retry also requires the thread to be visible. Hands-free and
manual replay keep their own behavior.
Recording cues and destination announcements remain available.

Automatic turn notices check for newer messages before speaking. A typed or
recognized message accepted by Sedes in the same thread, including a queued
message or one sent from another device, supersedes the older notice and its
automatic recording. A follow-up queued before the reply completes can suppress
that reply's voice notice too. Steering already associated with the responding
turn preserves its reply. Unsent drafts and unfinished recordings do not count.

A reply that has started playing continues; Sedes checks again before the
recording cue and microphone startup. Explicit **Play response aloud**, manual
recording, and question or approval notices keep their own behavior. If Sedes
temporarily cannot answer the pre-speech check, the reply may still play;
automatic recording always requires a successful current-target check.

Fresh completion settings select Final and Unclassified response text.
Provisional and Partial completion text are optional and can repeat their live
notifications. **Partial** has independent Script and Voice controls in
Notifications, initially off. It delivers a substantive answer while the agent
continues working and cannot trigger Auto-listen. **Turn progress** controls
provisional updates separately. Codex emits both kinds; Pi, Claude and OpenCode emit only
provisional progress. Hydrated history and text classified only at settlement
do not produce either event. Grok does not advertise these live signals.
OpenCode announces confirmed tool-call commentary after its tools settle while
the turn continues. Its final reply is classified when the turn settles, so
Final-only completion speech reads the final reply. Ambiguous OpenCode text and Grok completion text remain
Unclassified. Already stored completion replies keep their original
classification. Selected Partial
text is also available in completion notifications and explicit reply playback.

Automatic completion voice follows live completion changes. Loading completed
history or replaying retained provider events does not announce old replies or
start Auto-listen for them. Notifications missed while the
phone is disconnected are not replayed when it reconnects. Reconnecting while
the server is still processing a completion does not join that notification's
audience. Use **Play response aloud** to hear a stored reply explicitly.

For delivery problems, enable **Settings → Diagnostics → Voice diagnostics**,
clear the log, reproduce once, then **Copy log**. The bounded native log records
stream connectivity, receipt, queue decisions, and playback without recording
message text. See [Voice delivery diagnostics](../../developer/diagnostics.md#voice-delivery).

## Recording quality

On Android, **Voice settings → Upload quality** controls uploads from this
device. The microphone and saved recording retain mono 24 kHz PCM, so changing
upload quality does not change the saved source audio.

| Choice | Upload audio | Approximate audio data per minute |
| --- | --- | --- |
| Original (default) | Uncompressed PCM | 2.88 MB binary, or 3.84 MB with standard Base64 |
| High | Opus at 64 kbit/s | 0.48 MB |
| Low bandwidth | Opus at 24 kbit/s | 0.18 MB |

These figures exclude container and network overhead. Opus is lossy; recognition
quality depends on the recording and model. Original preserves the captured
samples. Quality selection is manual; Wi-Fi or cellular changes do not change it.

High and Low bandwidth are available only when **My own speech server** and the
selected model advertise the optional binary Opus extension. The same configured
URL is used. Original uses binary PCM when advertised, otherwise the existing
standard JSON/Base64 protocol. Direct OpenAI uses its standard protocol. Existing
server discovery requirements still apply; there is no new mandatory extension.
If the selected server or model cannot use a saved quality choice, select
Original explicitly. The app does not silently change codecs.

Finish or cancel an active recording before changing quality. Automatic retries
keep that recording's quality. An explicit **Retry recognition** for saved audio
uses the currently selected quality, so an interrupted upload can be retried
with less data without recording again. This preference is stored separately
from existing voice settings and survives profile removal. Electron continues to
use its existing PCM protocol and does not expose Android's quality selector.

## Speech text

In **Speak** mode, Android and Electron keep a blank reply out of the voice
queue. The device skips the announcement, playback and **Auto-listen** for
that completion, even when those options are on. A Hands-free session that
was already waiting for this turn resumes listening.

An empty reply or any combination of spaces, tabs, line breaks, other Unicode
separators, control characters and invisible formatting characters such as a
zero-width space counts as blank. This works with formatting cleanup on or off.
The client also skips blank chunks of long or streamed replies. Joiners within
words and emoji stay intact.

For a flow that sometimes needs a silent final reply, give the agent this instruction.

> When there is nothing to say, return only a single zero-width space (U+200B)
> as your final answer. Output the actual character without quotes or explanation.

Include the agent's final answer in the response phases selected for
notifications. The device needs to receive the blank text to recognize it.
If another selected section contains text, the completion follows your
usual settings. Notifications without reply text, separate progress events
and **Input** mode keep their existing behavior.

**Settings → Voice → Playback → Clean up formatting for speech** is on by default. It reads
Markdown as text, including link labels and code contents, with pauses between
paragraphs and list items. Tables use cell separators; task lists retain checked
and unchecked status. Footnote contents are read with numbered references.
Code symbols, ordinary punctuation, and literal HTML source
are preserved. Hidden link destinations and code-fence language labels are omitted.

Turn it off to send the original assembled text to the speech provider. The choice
is local to this Android device, applies to queued and future speech,
and does not interrupt a reply already playing. Displayed conversations and
stored transcripts are unchanged. If cleanup removes all the text from a
Markdown reply such as `---`, the device can still start an eligible
follow-up listen without making a speech request.

## Replay a reply

While voice is set to Input or Speak and speech is configured, each
finished turn's footer shows **Play response aloud**, a speaker after **Copy
response**. It is absent while voice is Off or speech setup is incomplete, and
in browser clients. Read-only and archived threads show it too.

The footer captures the version displayed when you tap the speaker. Both
views use the same text as **Copy response** and apply the same speech-text
cleanup when enabled. For full replies over 64 KiB of UTF-8, it sends the
prefix through the last complete character that fits and announces the
truncation. The agent tool `client.replay_turn` uses the server’s stored reply
and its configured completion phases.

A replay joins the voice queue behind current speech or recording, and starts at
once when voice is idle. The card then shows **Speaking · Replay**. It plays in
Input and Speak mode and ignores the filters for automatic playback:
notification enablement, per-event Voice actions, the notification switch in Quick settings, **Only play
from default thread**, and **Ignore voice started on other devices**.
**Clean up formatting for speech** and the speech text limit apply. A replay
reads the reply only, without a context line whatever **Read aloud** selects.
After playback, the current **Auto-listen** setting controls
whether it starts recording a new message to the replay's thread. This uses the
thread's current ability to accept ordinary input, so it can reply to an older
answer or queue a message behind a running turn. An unavailable, archived,
snoozed, read-only, or recovering target is still playable but does not start
recording. New thread activity during the start cue also prevents recording.
The default thread, pin, and viewed thread do not redirect this reply. Existing
Queue/Steer and Keep listening preferences still apply. With Auto-listen off,
replay remains speak-only. **Record** ends speech and starts an explicit reply
to that thread even with Auto-listen off; **Next** skips the speech and its
follow-up recording. **Stop** cancels the interaction and clears queued playback.
Tapping again while that
turn's speech is queued or playing adds nothing. Once speech finishes, you can
queue it again behind the reply recording. A replay counts against the queue limits; when it does not fit, the
button reports a full queue. Off and connection changes clear pending replays
with the rest of the queue. Losing the notification stream or changing a
notification policy keeps them. On Android, selecting Input while in Speak
stops playback and clears pending replays. You can still start a new replay
in Input.

An agent can queue the same replay; see [Agent controls](#agent-controls).

## Targeting and controls

Automatic listening after a notification stays attached to its source thread and
activity token. Before opening the microphone, Sedes verifies that the thread
is idle, available, has no blocking interaction or pending input recovery, and
has not begun newer activity. A missing or stale target leaves an announcement
without recording. Notifications without client-origin metadata, such as
automation, remain eligible when explicitly configured to speak then listen.
**Automation started** set to **Speak then listen** behaves as **Speak** in
practice: any target it carries is the automation's thread while that run's
turn is still in progress, and the turn's completion makes the target stale.
Readiness follows the server's current conversation owner even when no thread
view is open. Reading readiness does not start or reconnect a conversation.

With pinning off, voice keeps its last active thread after playback completes or
recording ends, including after recording **Cancel**. For example, if you are
viewing A and a message from B finishes speaking, the idle card continues to show
B and **Start** replies to B even with Auto-listen off. Playback **Stop** releases
that destination instead. Idle **Target this thread**, immediately left of
Start, releases B and returns the card to A. Deliberately navigating to another
thread while idle selects that thread; backgrounding and resuming on the same
thread keep the voice destination. An explicit choice in the voice target picker
takes priority.
In-app, widget, headset, and notification starts use the same destination. With no retained
destination, starts use the visible thread, then the saved **Default thread**
or a picker when no thread is visible. The ordinary idle viewed destination remains
selected when you leave the app, including after releasing the retained target
or idle unpinning.
An unavailable visible destination opens the
chooser rather than redirecting to the default thread.
Recording can target a running thread. While
voice is listening, the target picker on the voice card changes the target before
finishing starts. The voice destination picker puts the saved default first,
then the viewed thread if distinct, followed by other available threads in
descending order of last activity. Its checkmark identifies the recording
destination. When choosing a default in Settings, the saved thread comes first
as **Current default thread**. Recordings keep their target when you switch threads
except during [Hands-free](#hands-free). **Only play
from default thread** filters automatic playback and listening. This
preference follows the device, but each connection needs its own default thread.
Until one is selected, the idle card says **Default thread needed** and
the voice settings and quick sheet explain how to resume automatic voice.
Explicit recording remains available. The filter does not change its target.
**Ignore voice started on other devices** filters progress
and completion from another initiating client. Steering an existing turn does
not take over its origin.

**Pin default thread** supplies the initial target for new manual
recordings and clears the retained destination. Turning pinning off during an
interaction retains its current voice thread. Every manual Start uses an explicit
pending choice first, then the pinned default, retained destination, visible thread,
or saved default. A retained target works without a saved default; a missing pinned
default cannot redirect recording to another thread.
The row's **Choose target thread** popup overrides that initial choice for the
next recording without editing the saved default. It remains available with
pinning off and survives ordinary navigation. The pending choice clears when a
new manual recording starts, on Off, or on connection change; automatic replies
retain their notification targets. A missing initial target opens the target
picker without saving a replacement default. The **Default thread** selectors in
**Settings → General**, **Settings → Voice**, the voice sheet, and the thread
sidebar menu all edit the same shared preference. The voice selectors keep the
search and row styling of the recording picker. The choice is local to the client,
connection, and signed-in identity.
On Android it also supplies the background voice target. Pinning does not
redirect an active interaction.

While idle and showing a retained destination, the target icon releases it and
returns the card to the viewed thread, or the saved default or chooser when no
thread is visible. It is labelled **Target this thread** when the viewed thread
can accept a recording, and **Release voice target** otherwise. When an explicit
next choice or pinned default differs from the viewed thread, **Target this
thread** selects the viewed thread for the next recording without changing the
saved default or pin. It also works when the next destination is missing. The
shortcut is hidden when the card already targets the viewed thread, or that
thread cannot accept a recording. Idle notification Next and
headset Next release the same destination. They do not record, send a message,
navigate, or edit the composer. If the retained thread becomes unavailable,
Start reports the failure and keeps that target until you release it or choose
another; it never silently records into a different thread. Retention lasts only
for the current voice session and connection. Off, a connection change, or an
ended service session clears it.

By default, recognized input queues behind a running turn. With **Follow
composer's selected mode** on, Sedes uses the composer's Queue or Steer
selection when capture ends. In Android Hands-free, locking the screen or
putting Sedes in the background keeps the same destination. Sedes reads
that thread's saved preference and sends only your spoken words. If the
lookup fails or takes longer than two seconds, Sedes uses Queue. If you
switch threads after starting to speak, the original thread still uses
Queue. Steer applies to the current target. If that
target is no longer available or other queued input must deliver first, the
input queues. Backend support remains explicit: Codex and Pi use a turn target,
Claude and OpenCode a conversation target, and Grok has no steering. Spoken
input uses the normal composer when capture ends with the Android Activity and
app document foreground on the destination's current live Chat. The composer
remains available while Tasks, Files, or another workspace panel covers Chat;
selecting TUI or historical Chat does not enable composer voice submission. This
applies even to an empty composer and does not require keyboard focus. Speech precedes the existing text
body with a blank line between them, retaining attachments, the selected skill,
excerpts, notes, Task references, and thread references in one submission. Voice
does not refocus the text field or open the keyboard.

If Send is blocked while another panel covers Chat, the recording stays in
**Saved dictation** and the composer draft is unchanged. Open Chat to resolve
the restriction before retrying.

Switching threads after capture ends does not cancel that composer send. If the
original live composer is no longer available, the client waits for its final
draft save, reads the original thread's latest saved draft, and combines it with
the speech through the ordinary composer delivery API. Uploaded attachments and
other draft context remain included; the newly viewed thread is untouched. A
failed draft flush, draft conflict, or unfinished upload keeps the recording in
voice recovery rather than submitting incomplete context.
Returning to the original thread while its previous draft save is still pending
can also leave speech in **Saved dictation**; let that save finish before retrying.

Hiding or locking the app before speech is adopted, or a timeout preparing the
saved draft, prevents automatic submission. Recover speech from **Saved
dictation**, or from the original thread's draft if it was already saved there.
If speech is saved but delivery is unavailable, it remains in that draft for a
manual **Send**.

The server receives ordinary composer requests and applies normal input
validation.
After the composer accepts the combined draft, native ends the recording and
composer becomes the sole submission and recovery owner. Successful submission
clears the captured draft through the normal composer path; later typing and
ordinary Send recovery follow the same rules as typed input. No saved-dictation
Send or Resume action remains for accepted speech. If a save or delivery
acknowledgement is lost, inspect the original thread's draft, messages, and
recovery before trying again; speech may already be present.

Queued playback waits while that captured composer submission saves and sends.
After Sedes accepts the message, older automatic replies on the same thread
fail their normal freshness check and are skipped. Navigation or backgrounding
does not release this wait. A failed send or speech retained only as a draft
allows playback to continue, with recovery owned by the composer. If submission
cannot be confirmed within 90 seconds, voice reports the uncertainty and lets
playback continue through its normal checks; check Chat for the message's status.

Pending uploads or another temporary Send restriction leave the speech in the
composer with a notice to press **Send** when ready. Oversized input, a draft
conflict, or an in-progress draft mutation refuses the handoff before changing
the draft and retains the speech for voice recovery. Recordings that finish in
the background, on another viewed thread, in TUI, or in historical Chat use
native submission, preserving the composer. Saved dictation can still be added explicitly through its recovery
controls.

On Android, tap the double chevron on the voice bar to show or hide
**Large voice controls** above it. If the bar is crowded during recording
or playback, the chevron returns when voice is idle. Large controls start
off and the device remembers your choice across connections.
The panel stays in place in Input and Speak modes. Tap
**Record** when idle. While listening, use **Keep listening**, **Cancel** or
**Send**. During playback, use **Stop**, **Record reply** or **Next** when
available. Hands-free playback offers **Stop** and **Listen now**.
The compact bar still handles thread selection. When a recording
needs recovery, **Review saved dictation** opens the Voice quick sheet.
**Review voice settings** opens that sheet for storage and resume issues.
Turning the panel off leaves recording and playback alone.

The voice card appears under the composer in Input or Speak while voice is
connected, and whenever the selected connection has saved dictation. On pages
without a composer it sits on its own with a top margin and divider.

The first line names the recording destination. During playback it shows
the spoken thread or the destination you chose for an interruption. When
idle, it shows the target for the next recording. An explicit choice comes
first, followed by the pinned default, retained voice thread, visible thread
or saved default. Without a target, the card asks you to choose a thread.
The second line shows **Ready**, **Speaking**, **Listening** or another
current state.

**Listening** means the microphone is open. A dot in the microphone's upper
right corner appears when the device first detects speech and stays through
pauses. It resets with each recording. When you interrupt playback by voice
on Android, the dot appears immediately because the device has already detected
speech. The dot does not confirm transcription or delivery. An amber dot in
the upper left means an older saved dictation needs attention.

During speech and listening, **2 queued** means two more items are waiting to
play aloud on this device. A manual replay counts even in Input mode. Silent
Auto-listen requests do not count. When space is tight the notice kind gives
way to the count. On the narrowest screens the recording status takes priority. The card shows the latest voice error until
your next voice action, a reconnect, voice becoming ready, or the next
interaction starting. When the voice session needs to resume, for example
after Android refuses to start it, the card reads **Voice needs to resume** and
offers **Resume**, which works like **Resume voice** in Settings. A failed
connection hides the card; **Settings → Voice** then shows the error and
**Retry voice connection**.

Tap the title and status area to open the voice target thread. When the Android
sidebar is open, this area and empty space on the bar reveal the target thread.
Using the recording controls or choosing a thread in the picker keeps the sidebar open.
The small chevron beside the title
opens its target picker when changes are allowed. While listening,
choosing another recording target leaves the viewed thread unchanged. When idle,
the chevron chooses the next recording target without changing the saved default;
it does not navigate or start recording. A finishing recording keeps its destination fixed.
On mobile, the picker does not focus its search field automatically.
The compact bar keeps its title and status beside 40 px action buttons on all
screen widths. Ordinary playback shows **Next**, **Stop**, **Record**, hiding Next
when the queue is empty and Auto-listen is off. During Hands-free playback,
the controls stay on **Stop** and **Listen now**. Recording shows
**Keep listening**, **Cancel**, **Send**, with **Target this thread** immediately
left of Keep listening when available. Idle shows **Target this thread** beside
the infinity or microphone Start button when its destination differs from the
viewed thread. It uses the same target icon and hides
unavailable target and Stop actions so the text can use their space.
Record/Send stays at the right edge, and microphone preparation shows progress
there.

In **Hands-free**, the outline, repeat icon, status icon and phase stay purple while
the chat named in the bar is visible. They turn red when that chat is
elsewhere, the thread drawer or another panel covers it, or a notice has
no thread. The repeat icon stays visible throughout the session.
Outside Hands-free, Android uses blue for recording or playback in the
visible chat and red elsewhere. Electron uses red for recording and blue
for playback in every view. A queued reply affects the color only when
it starts playing.

While **Listening** on a different thread, the target icon offers **Target this
thread** when the viewed thread can accept a recording. It moves the entire
unsent recording, including speech already captured, to that thread without
restarting capture, sending, or navigating. It preserves Keep listening and
queued replies. The button stays visible but disabled while the switch is
pending; Cancel remains available. It disappears when the new destination is
confirmed or Listening ends. As with the chevron picker, switching makes an
automatic recording explicit and clears deferred server-issued voice actions.
Queued replies keep their original destinations; a later reply's Auto-listen
can start recording on its own thread again.

### Android home screen widget

Connect in Sedes and add **Sedes Voice** from your launcher's widget picker.
The widget, floating bar, voice card and notification control the same
session. The widget works without **Display over other apps** access.

- Tap the Sedes icon to choose **Off**, **Input**, **Speak** or **Realtime**.
  A check marks the current mode. Tap outside or press Back to dismiss.
  Input and Speak need speech setup and may prompt for microphone access.
  A canceled or failed start keeps the previous mode.
- The bar shows the current voice thread title on your home screen. Widen
  it to see longer titles. The badge turns red for recording, mint for
  playback and gold during a Realtime call. Purple marks Hands-free.
  On a narrow widget, the house sits beside the microphone while idle.
  During recording the mode menu stays available. Tap the title to find
  the default thread if the house does not fit.
- In **Realtime**, tap **Call GPT** or call your saved default thread.
  The widget checks availability when you tap. During a call you can mute
  or unmute, hang up, and share or stop the camera when available. These
  controls work with the floating bar hidden or disabled.
- Tap the status line or the space beside the title to open the displayed
  thread in Chat. With no target, this opens Sedes.
- Tap the title or its chevron to choose a thread or search. The widget
  lists the saved **Default thread** first, then the current voice target if
  different, then other available threads by most recent activity.
- Tap the house to target your saved **Default thread**. The house and
  picker both leave Chat, the saved default and the pin unchanged. While idle
  the choice applies to your next manual recording. While listening it moves
  the current recording once Sedes confirms the new destination.
- Recording continues while the picker is open. Silence can finish it
  on the original thread before you choose. Turn on **Keep listening** (∞)
  if you need time. A late choice cannot change the next recording.
- Tap the microphone (∞ when **Keep listening** is on by default) to start.
  While listening, use ∞ to change Keep listening, × to cancel or the arrow to
  send. During playback the bar offers applicable controls such as **Stop**,
  **Skip**, **Record reply** or **Listen now** in Hands-free.

Recordings started from the widget, including **Record reply** and **Listen
now**, send speech alone. Even if you open the destination Chat and use the
voice card's Send button, its draft and attachments stay in the composer.

**Open Sedes** opens the app for setup, recovery or resuming a stopped session. If Android kills the process, the launcher may keep an old
title and buttons until the next tap, refresh or app launch. A stale control
refreshes the bar without starting the microphone or sending anything.

### Android floating voice bar

On Android 11 or later, connect to your server and tap the **Floating bar**
icon in the Voice sheet or **Show floating bar** in **Settings → Voice →
Bars & shortcuts**. You can also hold the Sedes app
icon and tap **Floating voice**. You don’t need to pin a shortcut. The first
time, choose **Open Settings**, select **Sedes**, allow **Display over
other apps** and return. The home screen widget works without this access.

Showing the bar doesn’t start a recording or call. The bar, home screen
widget and notification use the same voice session. Hold the title to open
the Voice sheet. By default, you can use the floating controls in Sedes
even with **In-app voice bar → Always**. Turn on **Settings → Voice →
Bars & shortcuts → Hide floating bar in Sedes** to hide the floating controls while Sedes is
in front. Switch apps and the icon returns to its last position. With
**In-app voice bar → Hide when floating**, the bar below the composer
steps aside while the floating bar or icon is visible.

Screenshots and whole-screen recordings can include the floating bar,
its mode menu and any thread titles or search results shown in its picker.

- Recordings started or sent from the floating bar send speech alone.
  This includes **Record reply**, **Listen now**, messages that finish
  while the bar is expanded and follow-ups in a [Hands-free](#hands-free)
  session started there. The Chat draft and attachments stay in place.
  With the bar collapsed, an ordinary app or headset recording that ends
  in the matching live Chat still uses its composer.
- Tap the Sedes icon on the expanded bar to switch between **Off**,
  **Input**, **Speak** and **Realtime**, or choose **Collapse bar**.
  **Off** stops voice and keeps a gray power icon. Tap it to open the menu again.
  When starting voice, Android may ask for microphone access. Press
  **Back** to cancel a pending start.
- By default, tapping the collapsed icon expands the controls. Turn on
  **Settings → Voice → Bars & shortcuts → Tap floating icon to record** to also start recording
  when Input or Speak is idle with a ready destination. During recording,
  playback and Realtime calls, a tap still just opens the controls.
- Tap the microphone to record or hold it for Hands-free. Hold **Send** to
  change Hands-free without sending. Blue means idle or working, red means recording
  and mint green means speech is playing. In Hands-free the outline stays
  purple and the badge turns mint during playback, even on the collapsed
  icon. The blue ∞ holds this message open until you send.
- Tap the house to target the default thread. Tap the thread name to
  expand the picker below the bar. When a landscape keyboard leaves
  little room, search and results move beside the controls if they fit.
  Press Search on the keyboard to hide it for more room. Choose a thread
  or tap the name again to close the picker. Tap the status below a
  thread name to open that conversation.
- When a different thread is visible in Sedes, tap the crosshair to
  target it for the next recording, move a recording in progress, or
  redirect a voice interruption during playback. For a retained target,
  this releases the old target and follows the visible thread. The shortcut
  disappears outside Sedes. Home and the picker work over other apps.
  On narrow screens, use the picker for the default if the house is hidden.
- During playback, **Next** skips ahead when more speech is queued or
  Auto-listen is enabled. In Hands-free, **Listen now** resumes listening.
- In **Realtime**, call GPT or the default thread directly from the bar.
  Android may prompt for permissions the first time.
  The destination is fixed for the call. Use the bar to mute, unmute,
  share the camera on video-enabled calls, stop sharing, or hang up.
  A gold ring and handset mark a live call even when collapsed. The badge
  becomes a crossed-out microphone on mute and the ring dims on standby.
  The handset is blue between calls. **Show call cost** controls the
  estimate on both the expanded bar and the in-app bar. Tap the title
  to open the Voice sheet.
- Drag the leading icon to move the bar. Tapping outside the bar, menu
  or picker returns control to the app underneath and collapses the bar.
  The bar also collapses when the server accepts a message, including a
  queued message. To hide both bar and icon until you choose to show them
  again, tap the leading icon and choose **Hide bar** or use **Hide floating
  bar** in Sedes.
  You can also hold the icon still for two seconds and release.
  Dragging before you lift your finger keeps the icon on screen, even after
  the vibration. Hiding the bar leaves voice running. Use **Cancel**, **Stop**
  or **End call** to end the interaction.
- The bar hides when the screen locks and returns as an icon on unlock.
  Some apps and system screens can hide overlays. If Sedes disconnects
  or Android stops the process, reopen Sedes and tap **Show floating bar**
  again. You can revoke access in Android’s **Display over other apps** settings.

### Hands-free

**Hands-free** is a temporary session for sending several messages in a row.
After each successful send, Sedes listens again. The repeat icon stays
on while Sedes is sending or speaking. Wait for **Listening** to speak. On
Android, **Speaking · Listening** means you can also talk over the reply.

On Android or Electron, choose **Input** or **Speak**. Hold **Record** for
about half a second, or open the **Voice** sheet and tap the repeat icon
(**Rearm after each send**). Check the destination and tap **Start recording**.
If there is no destination, choosing one in the picker starts recording.
Resolve any saved dictation first. Holding either header icon shows its name.

While recording, tap the repeat icon or hold **Send**
to turn the session on or off without sending. The recording stays open and
keeps any speech already captured. If silence ends capture during the hold,
the message sends as usual and the hold can still change whether the mic
reopens while that send is in progress. With a keyboard, hold Space or Enter
on the focused button.

| While Hands-free is on | Result |
| --- | --- |
| Tap **Send** or pause until silence ends the recording | Send one message and listen again. |
| Switch threads before speaking | The bar shows the new thread, **Target this thread** disappears and the wait for speech starts over. |
| Switch threads after speech begins, including while sending | Finish the message on its original thread and listen next on the selected thread. |
| Tap **Target this thread** or use the picker while listening | Move the entire unsent message to the chosen thread, including speech already recorded. |
| Hold **Send** | Turn off Hands-free and keep recording. Tap **Send** to finish the message. |
| Tap **Cancel** | Discard the current unsent recording and end the session. |
| Say “stop listening” and pause | End without sending when stop commands and silence detection are enabled. |

**Keep listening** (∞) lets you pause within one message. **Auto-listen**
opens the mic for a follow-up after eligible notifications. Hands-free leaves
both preferences and **Interrupt spoken replies** unchanged.

If a click or other sound triggers recognition and the recording ends
automatically with an empty transcript, Hands-free listens again without a
tone or a retry limit. It sends nothing. Wait for **Listening** to return
before speaking.

The session ends if no speech is detected before the timeout, recognition
fails, you tap **Send** on an empty recording, or you turn voice off.
A failed or uncertain send or a draft kept for review also ends the session.

**Pin default thread** sets the initial destination unless you choose one.
Once you start Hands-free, opening another thread changes where your next
message goes. The thread shown in the voice bar is the destination of the current
recording. Locking the screen keeps that destination. Ordinary recordings and
notification-triggered Auto-listen keep their original targets.

When you open a thread that is still loading, Hands-free waits up to
ten seconds for it. If the bar already says **Listening**, you can speak while
it loads. The wait for speech starts over once the thread is ready if you
haven't spoken yet. Sedes holds delivery until it confirms the destination.
If the thread is read-only, unavailable or takes too long, the session ends
without sending the message to either thread. Ordinary recordings are discarded.
On Android, **Keep listening** preserves captured speech in saved dictation.

On Android, use **Speak** with **Interrupt spoken replies** on, voice volume above
zero and **Auto-send after silence** on to hear replies between messages.
This combination takes priority over **Wait for first update** and works
even with **Auto-listen** off. Your saved settings stay the same.

- After a successful send, the mic reopens immediately unless a reply is
  ready to play. Until the speech dot appears, incoming replies can pause
  recording. Once the dot appears, replies wait through pauses. Recordings
  you start yourself and recordings you put on **Keep listening** stay open
  even if a reply arrives before you speak.
- Replies play in queue order across threads. When you see **Speaking · Listening**,
  your interruption goes to the thread shown in the bar. If you sent to A
  and the bar now shows B, talking over the reply sends to B. Listening then
  returns to A or the thread you opened in the meantime. **Listen now**
  skips B and goes straight to that next recording destination.
- Listening resumes without another start tone after the queued replies
  or while an early reply waits for more text.
  When the last reply finishes with the mic ready and the next message
  goes to that same thread, Android keeps the mic open. You can start speaking
  as the reply ends. Sedes holds up to five seconds of new audio on the phone
  while it checks the destination and starts recognition. If the checks fail,
  Sedes discards those words. If setup takes longer than five seconds,
  wait for **Listening** to return and repeat your message. When the destination changes, wait for
  **Listening** on the new thread.
  **Listen now** takes priority over queued replies. **Stop** ends the
  session and leaves the remaining replies queued.

Otherwise the mic reopens as soon as the send succeeds. To hear an initial
reply first, choose **Speak** and **Read aloud → Messages**, set **Turn progress**
to **Speak** in Notifications, then turn on **Wait for first update** in
**Settings → Voice → Playback**. This preference applies to this device.

When a message starts a new turn, the bar shows **Waiting for update**.
The mic reopens after the first spoken progress update finishes, or after
the final response if it comes first. A silent final response ends the wait
immediately. Otherwise, if playback hasn't started after eight seconds,
listening resumes. **Listen now** skips the wait or the current
update. **Stop** ends Hands-free and leaves other replies queued.
Switching threads before playback starts listening on the new thread. An
unheard update stays in the queue if you switch threads or the wait expires.
If the update is already playing, let it finish or tap **Listen now** to
start recording on the new thread. Input mode, Queue and Steer sends skip
the wait.

Outside the Android combination above, other playback waits until the session
ends, then resumes in order subject to the usual eligibility and freshness
checks. **Auto-listen** still
controls eligible replies after playback. The usual Queue and Steer rules apply.

On Android the active voice service can keep going with the screen locked.
Use the notification to send or cancel. Saved dictation cannot restart
Hands-free. Toggle **Recording cues** in the **Voice**
sheet to silence recording and recognition tones.

### Keep listening and Send

During **Listening**, the infinity button toggles **Keep listening** for the current
recording. **Auto-send after silence** in the Voice sheet and **Settings →
Voice → Recording** sets the default for future manual and automatic recordings.
Leave it on (the default) to send on silence, or turn it off to start with
Keep listening. The idle Start button shows a mic for automatic sending or
∞ for Keep listening. During recording, tap ∞ to keep recording through
pauses. Tap again to restore ordinary silence and completion limits with
fresh clocks.
All audio and text already collected remain part of the same message. With or
without Keep listening, the right-side **Send** arrow stops capture, finishes
recognition, and sends one message. In Keep listening, headset Play/Pause does
the same, including finishing speech that has not yet been transcribed. If the
finished transcript is empty, voice ends the recording normally and continues
queued speech without sending a message. The X **Cancel** discards the unsent
recording. Explicit Send
is literal, including “stop”; it does not open a review step. It uses the same
foreground composer handoff as automatic completion, or native submission when
that composer is not eligible. Blank speech, recognized automatic stop commands,
and cancelled recordings leave the composer untouched.
The chevron picker and **Target this thread** can move the entire recording
until finishing. During Hands-free, navigation alone can move the
current recording only before speech starts.

**Long dictation timeout** defaults to 60 minutes and accepts 1–1,440 whole minutes.
The value is frozen for each recording. Its clock starts the first time Keep
listening is accepted, includes screen-off time, and never resets when toggled.
At the limit, capture stops and recognition finishes into **Ready to send**;
it does not send automatically. There is no on-screen timer or live transcript.

The left status icon opens the **Voice** sheet in every mode. In **Input**
and **Speak**, choose recording behavior, the default thread and a microphone.
**Speak** also shows playback controls. In **Realtime**, adjust
[call audio and the default thread](#gpt-live-calls-on-android-and-electron).
**All voice settings** opens **Settings → Voice** in any mode.
The default thread picker in either place edits the same
choice as **Settings → General** and the thread sidebar menu.
The sheet shows the current Hands-free phase, readiness or the latest error.
It offers **Resume voice** when a session needs it.

- **Record** ends current speech and starts a new reply to the spoken thread
  or the destination you selected with **Target this thread** during playback,
  even with Auto-listen off. It takes priority over queued speech and uses the
  thread's current input availability. The viewed thread, default, pin, and
  pending selection cannot redirect it. Starting consumes a pending selection.
- **Next** skips current speech and its optional follow-up recording, then
  advances to the next queued item. It preserves a separately requested agent
  thread switch or listen. A tap made during speech still cancels that reply's
  unsent recording if the microphone starts before the tap arrives. While idle,
  the target icon releases the retained voice destination; headset and
  notification Next do the same.
- **Stop** during Hands-free ends the session and leaves the other
  replies queued. **Stop** during ordinary playback cancels the current interaction and its automatic
  listen, clears queued speech including manual replays, and cancels pending
  agent-requested voice actions. It also releases the retained voice destination,
  whether the queue was empty or populated. The next manual recording uses an
  explicit pending choice first, then the pinned default, then the visible
  thread, or the saved default or chooser when no thread is visible. Stop does
  not start recording, navigate, or change the saved default or pinning. New
  messages can still play afterward; Stop does not turn voice off. While the
  microphone is preparing, listening, or recognizing, **Cancel** discards the
  recording unsent and preserves its voice destination and queued playback.
- **Off** clears queued audio, stops voice, and hides the service notification.
  An adopted recording is saved when interrupted by Off. The voice card stays
  visible for saved dictation. To keep a dimmed card while voice is off,
  choose **In-app voice bar → Always** on Android or enable **Show voice bar
  when off** on desktop in **Settings → Voice**. Start stays disabled and
  the status icon opens the Voice sheet. This choice is local to the device.
  Select Input or Speak in the Voice sheet or **Settings → Voice** to
  enable voice again. Configure the speech provider and credential first.
- Turning off **Quick settings → Notifications → Enabled** cancels automatic voice work
  and pauses scripts and recipient-thread delivery across clients. Explicit recording remains available.
- With **Recognize stop command**, only the complete utterances “stop” and
  “stop listening” are consumed locally. “Stop the server” is ordinary input.

Tap the Android service notification to open the current voice thread.
While idle, it uses the same destination as **Start**, in order of priority
from explicit choice to pinned default, retained destination, visible thread
or saved default. **Start** is available when recording can begin there.
The **Input** or **Speak** button switches modes.

During Hands-free, the notification hides **Auto-listen**.
**Speaking · Listening** means you can
interrupt the reply. Use **Send** or **Cancel** while recording and
**Listen now** or **Stop** while waiting or hearing a reply.

Outside Hands-free, **Auto-listen on** or **Auto-listen off** toggles
**Record after notifications**.
During playback, the expanded notification shows Record, Next, Stop, the
mode button and Auto-listen. During ordinary recording, it shows Send, Cancel,
the mode button and Auto-listen. With an idle retained destination, it shows
Start, Next, the mode button and Auto-listen. During Keep listening, it offers
**Cancel** and **Send**.

During Keep listening, headset Play/Pause finishes recognition and
sends any transcribed speech. Once any Send is finishing or sending, Play/Pause
leaves it in progress, including ordinary recordings sent from the on-screen arrow.
During microphone preparation, Play/Pause cancels the start. During ordinary
recording, Play/Pause cancels and discards
the unsent recording. Headset Stop always cancels and discards unsent recording,
including Keep listening. After cancellation or an empty transcript, queued
speech continues. With no queued work, voice returns to idle. During ordinary
playback, headset Play/Pause starts a reply when Auto-listen is on and
recording is available. Otherwise it skips the speech and follow-up.
Dedicated headset Next skips both. During Hands-free playback, Play/Pause
and Next both act as **Listen now**. Next also releases an idle retained
destination and leaves an active recording unchanged.
Neither the normal headset Play/Pause tap nor dedicated Next clears queued
playback. During ordinary playback, **Stop** in the app or notification
clears the queue and releases the retained voice destination. Dedicated headset Stop
keeps its existing cancellation behavior and preserves retention.
If a tap briefly cuts the sound and playback continues, use
[Voice diagnostics](../../developer/diagnostics.md#android-headset-taps)
to compare headset controls and audio changes with **Interrupt spoken replies** off and on.

Headset controls apply only during an active voice session. Android controls
lock-screen visibility and any promoted presentation; these are not guaranteed.
Opening the app restores the saved Input or Speak mode after its Sedes
connection is authenticated, provided microphone permission and speech
configuration are already available. This restores readiness; it does not start recording.
An existing session continues when the app goes to the background. After a
force-stop or process exit, open the app again to restore voice; it does not
cold-start in the background. If Android rejects a service start, use
**Resume** on the voice card, or **Resume voice** in the Voice sheet or Voice
settings, to retry.

## Audio, queue, and recovery

The default microphone is Android's current input. Defaults are a 30-second
speech-start timeout, 60-second maximum recording after speech starts,
60-second recognition-result timeout, 1,200 ms end silence,
512 ms startup pre-roll, cues enabled, and 100% voice and cue volumes. Input devices,
timing, cues, volume, and headset controls can be changed in Voice settings.
Microphones that share a product name are labelled with their input type and,
if still identical, a number. A preferred microphone is remembered by its type
and usable device address, or by its name when no stable address is available.
The picker refreshes when devices connect or disconnect and keeps an unavailable
selection visible. Reconnecting the same headset makes it available for the next
recording even if Android assigns it a new device ID. Ambiguous matches stay
unavailable; Sedes does not silently switch to a different microphone. Choose
**System default** explicitly to let Android choose the input. Losing or changing
the route during recording still stops capture and preserves adopted dictation;
reconnecting does not resume that recording automatically.

Android checks microphone levels locally every 100 ms while uploading audio.
In the Voice quick sheet, choose **Dictation environment** for this Android
device. Changes apply to the next recording. All three presets detect the
start of speech at 0.012 normalized RMS. After that, **Quiet** (the default)
counts quieter words down to 0.004. Try **Everyday** (0.005) if light noise
keeps resetting the silence timer, or **Loud** (0.008) for louder surroundings.
The two higher thresholds are provisional and can miss soft words. Switch back
to Quiet if speech cuts off early. The setting also affects transcription
breaks. Retrying a saved recording uses the current setting to split any
audio that had no segment boundary yet. Existing segments stay intact.
The setting leaves the silence interval and Realtime calls unchanged.
Tap **Send** to finish manually if background sound keeps dictation open.

Ordinary listening still ends at the configured
speech-wait, completion, or silence boundary. Keep listening suspends these
endpoints. Both modes divide audio at likely pauses and bounded hard cuts, usually
at most 60 seconds, and assemble final transcripts in order. Quiet audio is kept;
long silent thinking can still consume recognition requests. Recognition accuracy
at forced boundaries depends on the selected model. The result timeout applies
to each segment after the server acknowledges receiving it. Upload acknowledgment
has its own five-minute limit, also bounded by the remaining session lifetime.
Ordinary no-speech timeout ends without sending or restarting.

During transient recognition failures, an adopted recording keeps the microphone
open and shows **Reconnecting**, or a spinner beside the thread title on narrow
screens, while accepted audio accumulates in encrypted local storage.
Recovery is bounded to five retries and a 60-second failure window;
recognizing the same audio again can repeat provider cost. Permanent errors,
exhausted retries, or storage limits stop capture and keep any captured audio or
text as a saved draft. If an error occurs after Send, successful recognition leaves
the text ready for another explicit Send instead of submitting automatically.

Startup pre-roll warms the output only after audio has been idle. Voice holds
audio focus across consecutive speech, cues, and recording, so other media
resumes about 1.4 seconds after voice audio ends. On Android, a brief interruption
can lower the volume or pause a spoken reply for up to ten seconds. Recording
continues through temporary focus changes while the microphone is available.
Nearby sounds, including notifications, can enter the recording.

Permanent focus loss stops the current speech or recording. If keyboard
dictation or another app temporarily takes focus and Android silences the
microphone, Sedes stops recording without playing a failure tone. An input
route failure also stops recording. An adopted
recording with captured audio or text is retained as saved dictation. Text already recognized
still submits if only its success tone is interrupted. A Bluetooth
headset microphone is used once Android connects its voice link; recording
waits up to 5 seconds for that route and otherwise reports that the microphone
could not be routed.

On Android, **Announce recording thread** is off by default. You can change it
under **Recording** in the Voice sheet or in **Settings → Voice**. When
on, a new recording started from the headset or notification while idle begins
with “Replying to {thread title}.” using the current title of the thread that
will receive it. This also applies to a separate start just after playback ends.
Explicit agent requests to listen on a thread also announce when accepted
in the background or when the app leaves their original foreground context before
recording starts. In-app starts, foreground agent requests, interrupting playback
to reply, and automatic follow-up recordings skip the announcement. Headset and
notification starts announce even if the app is visible.
Long titles are shortened and blank
titles are announced as “Untitled thread”. The title finishes playing before the
usual start cue and microphone preparation. The input shows **Announcing thread…**
with **Cancel**; headset Stop or Next can cancel it too. If the announcement fails,
recording does not start. Internal recognition retries, reconnects, Keep listening,
and retargeting an existing recording do not repeat it.

With **Recording cues** on, a rising tone marks the start of an interaction.
A single tone confirms recognition. Check input recovery for any later delivery
problem. A descending tone signals failed recognition, an automatically
recognized stop command, or an explicit Stop while recognizing. An empty
explicit Send ends without a completion tone. **Cue volume** controls all three
tones independently of speech volume. Completion tones play after microphone
capture stops. Turning voice Off or switching connections cancels pending cues
without another tone.

With **Keep listening** off, a brief noise can register as speech. If the
recording ends automatically and the entire transcript is blank, Android
discards it and listens again without a failure or start tone. **Hands-free**
does this after every blank result. Outside Hands-free, Android retries once
for both manual recordings and automatic follow-ups.
Speech during finalization and restart can be missed. Wait for **Listening**
before speaking again. Stop, Off, a changed target, or permanent loss of audio focus can
prevent the retry. A no-speech timeout ends listening in either mode.
Outside Hands-free, a second blank also ends listening. No blank input is sent.

One logical notice completes before another begins, including all speech
chunks, audio drain, recognition, and admission. Long speech is split at safe
boundaries using the speech text limit (default 4,096 UTF-16 units). A provider
may also enforce a token limit, so reduce the text limit if a selected model
rejects long input. Context is spoken once. Blank chunks or successful responses
that produce no audio are skipped; provider errors remain visible.
Recognition starts after actual AudioTrack drain,
never between chunks.
Incoming PCM uses a bounded private cache file so fast synthesis can run ahead
of playback without retaining the whole recording in memory. Each speech
request is limited to ten minutes of audio and 256 MiB of cache data. If the
duration limit is reached, reduce the speech text limit to make smaller
requests. Completed, stopped, and failed playback removes its cache file.

The pending queue holds at most 64 items and 256 KiB of complete UTF-8 speech,
excluding the active item. Repeated attention notices with the same explicit
thread/event/subject identity may coalesce. Distinct progress, partial, and
completion items remain distinct. Overflow drops incoming progress first;
other arrivals can evict old pending progress. Partial answers are retained
with the same priority as completion notices. Dropped counts appear in Voice settings.

Interrupted adopted recordings appear in the existing toolbar as **Saved dictation**
with their target and **Retry**/**Discard** actions. Fully recognized text appears
as **Ready to send** with **Send**/**Discard**. The status icon opens the same recovery
item in a separate section with **Copy text**, **Add to composer**, **Discard**,
and **Send**. Saved dictation remains visible with voice
Off and after restarting the app. Retry recognizes only unresolved audio and
requires an enabled, configured voice session; it never opens the microphone or
sends. Sending complete text needs only the Sedes connection. **Recording
interrupted** means capture stopped without finishing normally; it does not
assert that spoken words were lost. Once the saved audio has been transcribed,
press **Send** to submit that text. There is no additional acknowledgement checkbox.

**Add to composer** opens the recording's original thread and appends its fully
recognized text to the existing draft, preserving its text and attachments.
The composer uses its normal autosave; nothing is sent. The saved dictation
remains available until you send or discard it explicitly. The action reports
**Added to composer** and cannot add the same saved revision again while this
app session and voice connection remain open. If the combined draft exceeds the composer's limit, it stays
unchanged and **Copy text** remains available. Finish transcription before adding
an item that still has unrecognized audio.

**Discard** asks for confirmation before deleting the saved recording; the
confirmation warns when audio that has not been transcribed would be lost.
It can also cancel an active recovery Retry or Send. It cannot withdraw input
Sedes has already received. Ordinary **Stop** preserves saved recovery data.
An older input whose admission is uncertain stays accessible while ordinary
recording continues, but must be resolved before adopting another recording.
Use **Start new recording** in the Voice sheet when that older item permits it;
the new recording uses the normal voice-target selection.
With **Auto-send after silence** off, resolve the older saved dictation
first; new manual and automatic recordings cannot start, and no start cue plays.
An interruption that leaves no saved audio or text reports its cause without
keeping an empty draft or blocking the next recording. This also applies when
the first audio buffer could not be saved; there is no empty draft to restore
after restarting the app.

Recording storage is encrypted, device-local, and excluded from backups. Each
recording permits 32 MiB of unresolved PCM and 128 unresolved segments; all
recordings together fit a 64 MiB device budget. Successfully recognized audio is
reclaimed after its text is safely saved. Reaching a limit stops and preserves
the recording. Complete messages are limited to 256 KiB of UTF-8 text; overflow
remains available through Copy and Discard, without truncation. Removing a server
profile deletes its saved recordings. Corrupt or inaccessible recording storage
is preserved and reported, never replaced with an empty draft.

Chat drafts, speech, stashes, and restored queued text all use the same 256 KiB
UTF-8 limit. Combined speech, typed text, and materialized context must fit the
existing aggregate input budget; attachment-file limits remain separate.
**Restore to composer** uses the normal empty-draft requirement. **Copy full
text** on a queue row preserves complete text without changing the queued input
or composer; save it before choosing **Dismiss** if you want to keep it.

The recovery and receipt behavior below applies to native submission. Speech
accepted by the foreground composer uses normal Chat recovery instead, without
a separate voice recovery item.

Native-submitted input is journaled atomically in encrypted, backup-excluded
native storage before sending. It carries one immutable mutation ID and original
target. When Sedes accepts it, or a later receipt read finds it, the journal
entry is removed and delivery follows the thread's normal queue. When Sedes
definitively rejects it, for example because the thread is archived or does
not support the requested Steer, an ordinary input entry is removed and Voice
settings reports the reason. An adopted recording retains its text for Copy or
Discard; Send is disabled for a definitive rejection.

When the outcome is unknown, such as after a lost reply or a server error,
voice reads the server receipt without resending. A temporary refusal is
handled the same way: Sedes answers 503 while the thread's runtime is starting
or changing, the thread is still being created, or its queue is full. So is a
refusal because the thread has an uncertain operation to resolve first; resolve
it in the thread, then use **Resume input**. If that is still uncertain,
voice frees itself for other notices and recording, reports the uncertain input
once, and keeps it under **Pending input recovery** in Voice settings. It keeps
checking the receipt automatically, from 2 seconds doubling to 60, up to eight
times, and starts again after reconnecting to Sedes. It never resends
automatically. **Resume input** checks again and resends the same input
identity only if Sedes has no record of it. **Discard** deletes the saved input
from this device and stops checking; it cannot withdraw input Sedes already
received. For an adopted recording, these actions are merged into its saved
dictation item: **Send** checks the receipt before any retry, and **Discard**
coordinates the recording and admission records. There is no duplicate Resume
input entry for that recording.

Once a receipt shows that Sedes has the input, voice treats it as delivered,
including a first send whose new conversation is still being created. If that
creation is interrupted, recover it from the thread's first-send recovery card,
as for a composer first send; see
[First send is uncertain](../../user/troubleshooting.md#first-send-is-uncertain).

After cancellation, logout, profile departure, or Off, recovery only reads
receipts until a new explicit **Resume input** action authorizes another
same-ID admission attempt. An absent receipt alone is not proof that an earlier
request cannot still commit. Removing a server profile deletes its default-thread
selections and saved input on this device, preserving general voice preferences
and speech credentials. Saved voice records that are corrupt
are set aside and reset to defaults, with an error naming what was reset. A
temporary Android Keystore failure keeps the saved data and reports that voice
storage is unavailable.

Voice settings lists up to three recent distinct errors. **Clear errors** hides
them on this device until a newer error occurs.

## Verification without external models

The ordinary suite covers server admission, the direct-input HTTP routes and
notification policy frame, token validity, migration, policy invalidation, live
progress, and native-state synchronization. `android:verify`
checks the exact permission/service allowlist, runs JVM tests, and builds app
and instrumentation APKs.

The host transport lane runs the Android Java transport against a real local
speech server with deterministic speech workers. Set the repository path to a
checkout containing the Realtime implementation, with its locked dependencies
installed. It requires Python 3, `prlimit`, and ffmpeg, but no GPU or live keys.

```sh
env -u NODE_ENV npm run android:verify
env -u NODE_ENV \
  SEDES_SPEECH_SERVER_REPOSITORY=/absolute/path/to/openai-speech-server \
  OPENAI_SPEECH_FFMPEG=/absolute/path/to/ffmpeg npm run test:speech
```

The full-system lane also starts real Sedes and stock OpenCode with a loopback
model fixture:

```sh
env -u NODE_ENV SEDES_RUN_REAL_OPENCODE=1 \
  SEDES_SPEECH_SERVER_REPOSITORY=/absolute/path/to/openai-speech-server \
  OPENAI_SPEECH_FFMPEG=/absolute/path/to/ffmpeg \
  SEDES_VOICE_ANDROID_SERIAL=emulator-5580 npm run test:voice
```

Use an explicitly selected disposable emulator: this command clears Sedes app
data on that emulator between scenarios. `opencode2` must be available or set
`SEDES_REAL_OPENCODE_EXECUTABLE`. Omit `SEDES_VOICE_ANDROID_SERIAL` to run only
the host lane; Android cases are then reported as skipped. The harness owns
isolated server state and ports, removes its reverse rules, and writes logs
under `test-results/voice-run-*`.

The Android lane drives the actual bundled UI and AudioTrack. Deterministic
microphone PCM replaces only the audio source for repeatability; a separate
instrumentation smoke test exercises real AudioRecord start/read/stop and
AudioTrack drain. This does not establish speech quality, physical headset
routing, or device-specific background reliability. Check those on the intended
device with real ASR/TTS providers before relying on unattended voice operation.

See [Native voice testing](../../developer/native-voice-testing.md) for emulator
setup, harness boundaries, and evidence interpretation. Return to
[Android](android.md) or [Packaged clients](index.md).
