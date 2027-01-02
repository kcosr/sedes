# Changelog

User-facing changes are collected here before release. See the
[release process](docs/developer/release-process.md) for version policy and checks.

## [Unreleased]

### Breaking Changes

- Migration 202 returns in-flight **Park until done** threads to Active. Refresh
  tool discovery for `thread.set_state@3`, `thread.status@11` and `thread.list@15`.
  Running threads report Active with a pending action. See [upgrade notes](docs/operator/operations.md).
  ([#254](https://github.com/kcosr/sedes/pull/254))

- Stop older sidecars and OpenCode runtimes cleanly before upgrading the
  server, sidecars and workers together. Upgrade installations sharing one
  account before restarting OpenCode. Earlier locks and crash records need
  host inspection. OpenCode recovery now uses `--terminate-owned-group`. See
  [runtime recovery](docs/operator/operations.md#opencode-runtime-recovery).
  ([#243](https://github.com/kcosr/sedes/pull/243))

- Upgrade server and clients together for client protocol **231**, native voice bridge **35** and notification payload **6**. Update notification scripts to accept v6. Steer/Queue is now saved per thread and shared across devices. Existing threads start with Steer. Agent sends use the recipient’s preference when it is busy. See [conversation controls](docs/user/conversations.md#send-steer-queue-and-stop).
  ([#179](https://github.com/kcosr/sedes/pull/179), [#181](https://github.com/kcosr/sedes/pull/181), [#195](https://github.com/kcosr/sedes/pull/195), [#216](https://github.com/kcosr/sedes/pull/216), [#217](https://github.com/kcosr/sedes/pull/217), [#220](https://github.com/kcosr/sedes/pull/220), [#221](https://github.com/kcosr/sedes/pull/221), [#226](https://github.com/kcosr/sedes/pull/226), [#230](https://github.com/kcosr/sedes/pull/230), [#231](https://github.com/kcosr/sedes/pull/231), [#255](https://github.com/kcosr/sedes/pull/255), [#256](https://github.com/kcosr/sedes/pull/256))

- Update the server, sidecars, and Sedes tool executables together for
  `agent_tools_cli@9`, the 64 KiB discovery budget, and the Execution and
  Quota catalog groups. OpenCode uses MCP helper protocol **6**. For quota
  checks, update Claude workers to `claude_runtime@5`, Claude sidecars to
  `claude_persistent_runtime@9` and Antigravity sidecars to
  `antigravity_account_usage@2`. See
  [agent-managed configuration](docs/operator/configuration.md#agent-managed-configuration).
  ([#152](https://github.com/kcosr/sedes/pull/152), [#216](https://github.com/kcosr/sedes/pull/216), [#262](https://github.com/kcosr/sedes/pull/262))

- Execution Settings uses client protocol **179** and runtime wire **18**.
  Upgrade clients, the server, sidecar and bundled workers together. On a current host, adding a supported
  backend, connection, workspace root or operation applies to the existing
  service while other turns and terminals continue. Settings shows which
  changes are ready, which need the host, and which apply on the provider's
  next launch. If an upgrade disables competing Antigravity backends on a local
  host, Settings lets you confirm each previous runtime’s retirement after
  inspecting that host. See [execution settings](docs/user/settings.md#saving-and-runtime-state).
  ([#150](https://github.com/kcosr/sedes/pull/150))

- Native Pi reduces round trips before sending a message on an attached thread.
  Drain retained native Pi work using the currently installed main and sidecar
  before upgrading both to native Pi runtime capability **4**.
  See [native Pi setup](docs/operator/backends/pi-native.md).
  ([#143](https://github.com/kcosr/sedes/pull/143))

- Codex app-servers, managed TUI and Codex CLI research still support stable
  **0.177.1 or newer**. Sedes is tested through **0.180.0**. It handles the
  new reply and history fields and requests only the three Speed flags.
  Settle active work and update the Sedes server and execution sidecars
  together before upgrading Codex. Existing supported Codex installations
  can stay in place. Remote execution
  requires Codex runtime protocol **6** and managed TUI requires
  `codex_managed_tui@3`. Remove retired Guardian and search settings, plus
  `features.incremental_tools_legacy_gcp` for 0.180.0. See
  [Codex upgrade requirements](docs/operator/backends/codex.md#version-compatibility),
  [Persistent Speed](docs/operator/backends/codex.md#persistent-speed) and
  [Codex archival](docs/operator/backends/codex.md#archiving-conversations).
  ([#85](https://github.com/kcosr/sedes/pull/85), [#112](https://github.com/kcosr/sedes/pull/112), [#136](https://github.com/kcosr/sedes/pull/136), [#164](https://github.com/kcosr/sedes/pull/164), [#235](https://github.com/kcosr/sedes/pull/235), [#255](https://github.com/kcosr/sedes/pull/255), [#267](https://github.com/kcosr/sedes/pull/267))

- Android now requires Android 10 (API 29) or newer for native Opus encoding.
  ([#128](https://github.com/kcosr/sedes/pull/128))

- Process ownership locks now use directories with per-owner records. Stop
  older servers cleanly before upgrading; leftover regular-file locks require
  explicit recovery after confirming the prior owner and its native children
  have exited. See [state and process ownership](docs/operator/operations.md#state-upgrades-and-backups).
  ([#124](https://github.com/kcosr/sedes/pull/124))

- Web research now uses the local Codex CLI with live search. Upgrades disable
  the old Grok research selection; authenticate Codex and enable **Codex CLI
  research** in Settings to use it again. Grok credentials and search sessions
  are not transferred, and this tool no longer provides Grok's dedicated X
  search. See [Web search provider](docs/operator/configuration.md#web-search-provider).
  ([#121](https://github.com/kcosr/sedes/pull/121))

- Upgrade the server and browser/packaged clients together for client protocol
  **188**. Upgrade Claude and Codex sidecars with the server for
  `claude_persistent_runtime@9` and `codex_runtime@2` to check an unopened
  thread’s activity. Upgrade Antigravity sidecars to `antigravity_runtime@10`
  for [thread permission settings](docs/operator/backends/antigravity.md#tool-permissions).
  Rebuild Android and Electron clients for native voice snapshot **17**
  and the early reply subscription for progress updates and final answers. See
  [early reply playback](docs/operator/clients/voice.md#early-reply-playback).
  ([#165](https://github.com/kcosr/sedes/pull/165), [#169](https://github.com/kcosr/sedes/pull/169), [#178](https://github.com/kcosr/sedes/pull/178), [#226](https://github.com/kcosr/sedes/pull/226))
  Migration 175 preserves inline thread mentions in delivery snapshots.
  Thread inventory uses `parked` with `park` and `unpark` actions.
  Existing parked threads and saved sidebar visibility preferences carry over.
  Provisional voice notifications now carry the thread’s park revision.
  Turn bookmarks may omit the user prompt for replies that continue
  without one. Clients can verify exact abandoned inputs after Force Reset.
  Antigravity targets add a normalized brand and execution configuration.
  Chat excerpts captured from highlighted questions retain their quote
  style in drafts and sent messages. Account quota snapshots now include the
  execution target's backend identity. Research settings now select Codex CLI.
  Remote environment configuration adds the required connection compression
  setting. Usage requests now select report sections and load filter choices
  through a separate endpoint; see [Usage accounting](docs/internals/usage-accounting.md#analytics-read).
  Provider-feature mutations now require explicit mutation revisions;
  Codex Speed uses its strict v3 action/result contract. Sedes tool policies replace cross-boundary approval modes with
  independent project/environment limits: queries filter to scope and direct
  outside requests are denied. Legacy thread-only policies are disabled for
  review rather than broadened. Saved Agent `list/get/options/create/update`
  contracts advance to version 7 and thread-create to version 7. Agent context
  advances to version 5, thread status to version 10, and thread listing to version 14.
  Thread state changes and summary searches use version 2.
  Automation tools that return thread inventory advance to `list@3` and
  `get/create/update/set_state@4`. See [agent tool contracts](docs/internals/agent-tools.md#catalog-and-effects).
  Thread-message transcripts advance to version 6, identify automatic follow-ups, and support reads after a specific send. `thread.send@5` reports its admission mode and defaults to callbacks between threads. Set `callback: false` for a one-way handoff. See [tool policy sets](docs/user/tool-policies.md).
  ([#96](https://github.com/kcosr/sedes/pull/96), [#112](https://github.com/kcosr/sedes/pull/112), [#116](https://github.com/kcosr/sedes/pull/116), [#142](https://github.com/kcosr/sedes/pull/142), [#156](https://github.com/kcosr/sedes/pull/156))
  ([#163](https://github.com/kcosr/sedes/pull/163), [#182](https://github.com/kcosr/sedes/pull/182), [#224](https://github.com/kcosr/sedes/pull/224))

- Upgrade execution sidecars with the server for runtime wire version **17**
  and negotiated traffic compression. Incompatible active services retain the
  existing interruption checks; see
  [persistent service upgrades](docs/operator/operations.md#persistent-remote-services).
  ([#116](https://github.com/kcosr/sedes/pull/116), [#123](https://github.com/kcosr/sedes/pull/123))

- Upgrade OpenCode to stable stock **2.3.0 or newer** on every execution host.
  Update the server and OpenCode sidecars together for private runtime protocol **7**. See
  [OpenCode setup](docs/operator/backends/opencode.md).
  ([#93](https://github.com/kcosr/sedes/pull/93), [#123](https://github.com/kcosr/sedes/pull/123), [#134](https://github.com/kcosr/sedes/pull/134), [#176](https://github.com/kcosr/sedes/pull/176))

- Automation management now uses explicit automation IDs and the
  `/api/automations` collection. Update automation agent-tool versions and
  operator scripts; create/run-now requests require stable mutation keys.
  The operator CLI attaches to existing threads. See the
  [automation CLI](docs/operator/automation-cli.md).
  ([#88](https://github.com/kcosr/sedes/pull/88))

- This client protocol also includes account-wide automatic model retry settings
  and automatic follow-up attribution, explicit skill-catalog refresh intent,
  dismissible runtime notices, Page
  responses, HTML page downloads and shared download metadata,
  larger composer reference lists, the updated
  native voice bridge, Windows notification script paths, multiple named
  automations per thread, dismissal of automation results, and removal of
  unused global inventory totals and bulk Park task confirmation fields.
  Rebuild Android
  and Electron with their bundled clients. See
  [Page responses](docs/user/html-previews.md#send-a-page-response),
  [voice input](docs/operator/clients/voice.md), and
  [notification scripts](docs/operator/configuration.md#notification-scripts).
  ([#81](https://github.com/kcosr/sedes/pull/81), [#83](https://github.com/kcosr/sedes/pull/83), [#87](https://github.com/kcosr/sedes/pull/87), [#88](https://github.com/kcosr/sedes/pull/88), [#92](https://github.com/kcosr/sedes/pull/92), [#95](https://github.com/kcosr/sedes/pull/95), [#111](https://github.com/kcosr/sedes/pull/111))

### Added

- Use [Worker requests](docs/user/tool-policies.md#handle-requests-from-workers)
  to let a coordinator receive notices, answer questions and allow or deny
  one-time commands on its own Claude and Codex workers. The
  final result still arrives separately. Refresh discovery for `thread.messages@7`.
  ([#294](https://github.com/kcosr/sedes/pull/294))

- Electron can show [desktop activity](docs/operator/clients/electron.md#desktop-activity)
  in the menu bar or tray and a pinned widget. Preview thread status,
  dismiss reminders and mark replies read across clients. Select the logo
  to open Sedes. Start calls or send speech without including drafts.
  Enable it in **Settings → General** and choose **Hide when floating**
  in Voice settings to avoid duplicate controls.
  ([#290](https://github.com/kcosr/sedes/pull/290), [#291](https://github.com/kcosr/sedes/pull/291))

- Successful replies in threads that agents create or fork no longer count
  as unread by default. Turn on [Show unread replies from helpers](docs/user/settings.md#unread-replies-from-helpers)
  in **Settings → General** to include them across your devices.
  ([#292](https://github.com/kcosr/sedes/pull/292))

- [Open self-contained HTML](docs/user/html-previews.md) directly in Files.
  Headers start hidden for HTML, images in Files and Pages documents.
  **Show headers** remembers your choice across both panels. Leave an
  HTML preview with **Escape** or the floating exit button. Full-window
  pages fill the viewer and get a taller inline preview in Chat, where
  you can pinch and drag before entering interaction mode. In Pages, **Send**
  follows the header toggle in the floating zoom bar on desktop and mobile.
  ([#284](https://github.com/kcosr/sedes/pull/284), [#287](https://github.com/kcosr/sedes/pull/287))

- In [Notifications](docs/user/settings.md#notifications), **Main only** limits
  **Send to thread** per event to ungrouped threads and each group’s main
  thread. It starts on for new settings and off for existing settings.
  ([#282](https://github.com/kcosr/sedes/pull/282))

- Enable [Open link](docs/operator/clients/voice.md#open-links-on-android) in
  a thread’s **Client controls** to let its agent open HTTPS links on the
  unlocked Android device that started the turn. With **Display over other
  apps** access, Sedes can also open links while you use another app, even
  with the floating bar closed. Refresh tool discovery for the existing
  `client.*` tools at schema version 4.
  ([#276](https://github.com/kcosr/sedes/pull/276), [#278](https://github.com/kcosr/sedes/pull/278))

- On Android 11 or later, choose [Show floating bar](docs/operator/clients/voice.md#android-floating-voice-bar)
  in Voice or **Settings → Voice** to record, switch threads or control
  Realtime calls over other apps. With **Hide floating bar in Sedes**, the
  floating icon steps aside in Sedes and returns to the same spot when you
  switch apps. **Hide bar** removes it without stopping voice.
  Screenshots and screen recordings can include the floating controls.
  ([#277](https://github.com/kcosr/sedes/pull/277))

- Add the [Sedes Voice home screen widget](docs/operator/clients/voice.md#android-home-screen-widget)
  on Android to record, switch voice threads, open the selected Chat,
  return to the default target and control playback from the launcher.
  It shares the floating bar's dark background, colored outlines and four
  voice modes. Start a Realtime call, mute, share or stop the camera and
  hang up directly from the widget. On Android, switching modes now ends
  incompatible activity automatically. Switching between Input and Speak
  keeps recordings and Hands-free running. Rebuild the Android client.
  ([#273](https://github.com/kcosr/sedes/pull/273), [#277](https://github.com/kcosr/sedes/pull/277))
- Adjust [Realtime call volume](docs/operator/clients/voice.md#gpt-live-calls-on-android-and-electron)
  during calls on Android and Electron. Android can also play replies through
  a Bluetooth speaker or headphones while using the phone microphone.
  Both settings are under **Settings → Voice → Realtime calls**.
  ([#266](https://github.com/kcosr/sedes/pull/266))

- Highlight words, phrases and wildcard matches in agent replies and summaries
  under [Appearance → Chat formatting](docs/user/settings.md#chat-formatting).
  Each rule has a color and optional bold text. Rules sync across devices.
  Questions keep their red dotted underline and full-question quote shortcut.
  ([#265](https://github.com/kcosr/sedes/pull/265))

- Grant **Quota → Read account quota** to let agents check remaining Codex,
  Claude and Antigravity allowances and reset times. Agents can refresh stale
  readings across authorized backends without opening conversations. See
  [account quota tools](docs/user/tool-policies.md#read-account-quota).
  ([#262](https://github.com/kcosr/sedes/pull/262))

- Android **Voice diagnostics** now shows headset taps received by Sedes,
  how Sedes handled them, and audio routing, focus and voice interruption
  events. See [how to capture a headset tap](docs/developer/diagnostics.md#android-headset-taps).
  ([#260](https://github.com/kcosr/sedes/pull/260))

- Group stacks open a saved main thread. Choose **Make main in group** from a
  member’s menu. A spinner beside the group name counts other visible threads
  at work in Card and Compact views. See [thread groups](docs/user/organize-work.md#stack-related-rows).
  ([#252](https://github.com/kcosr/sedes/pull/252))

- In Android Speak mode, turn on **Interrupt spoken replies** to talk over a
  reply when the bar says **Speaking · Listening**. Your message goes to the thread you
  hear. In Hands-free, queued replies can play
  between messages until you start speaking. Listening resumes after playback.
  A dot shows when the mic detects possible speech. **Target this thread**
  redirects your reply to the open chat without stopping playback.
  See [voice controls](docs/operator/clients/voice.md#interrupt-spoken-replies).
  ([#248](https://github.com/kcosr/sedes/pull/248), [#249](https://github.com/kcosr/sedes/pull/249), [#258](https://github.com/kcosr/sedes/pull/258))

- Android [voice interruptions](docs/operator/clients/voice.md#interrupt-spoken-replies)
  can use the phone mic with a Bluetooth speaker while keeping media playback.
  Headsets still use their own mic by default. Choose the built-in mic to keep
  Bluetooth media audio with headphones.
  ([#250](https://github.com/kcosr/sedes/pull/250))

- Start [Hands-free](docs/operator/clients/voice.md#hands-free) from the Voice
  sheet or hold **Record** on Android and Electron. During recording, toggle
  it in the sheet or hold **Send** without sending. The repeat icon and bar
  stay purple in the target chat and turn red together when it's out of view.
  If a sound triggers recognition but the transcript is empty, Hands-free
  silently listens again every time. The usual silence timeout still applies.
  Android Hands-free now honors **Follow composer mode** when the phone
  is locked or Sedes is in the background.
  On Android, when the last reply finishes with **Speaking · Listening**,
  Hands-free can keep the same mic open for the next message to that thread.
  The microphone follows thread switches between messages
  and waits up to ten seconds for a newly opened thread to become ready.
  Choose whether to hear the first spoken update under **Playback** and toggle
  recording cues in the Voice sheet. The queue count shows only pending audio.
  In Input mode, only the thread on screen can trigger Auto-listen when it finishes.
  ([#247](https://github.com/kcosr/sedes/pull/247), [#258](https://github.com/kcosr/sedes/pull/258))

- Android can record the last 20 launches and resumes to help diagnose slow
  returns. Enable [Startup and resume diagnostics](docs/user/settings.md#diagnostics)
  and use **Copy log** to compare WebView responsiveness, JavaScript work and
  rendering times.
  ([#244](https://github.com/kcosr/sedes/pull/244))

- Agents can [group delegated threads](docs/user/provider-features.md#delegate-work-to-another-thread)
  with the caller, filter by creator, and see which saved Agent started a thread.
  Threads that agents create for delegated work start with **Voice playback**
  off. Choose **Use default** to restore your device's preferences.
  Turns that return a callback skip automatic speech and auto-listen. The
  caller's reply follows its own voice settings.
  ([#241](https://github.com/kcosr/sedes/pull/241), [#251](https://github.com/kcosr/sedes/pull/251))

- Android's [**Large voice controls**](docs/operator/clients/voice.md#targeting-and-controls)
  add easy-to-tap buttons above the voice bar for recording, listening and playback.
  Tap the double chevron on the voice bar to show or hide them.
  ([#240](https://github.com/kcosr/sedes/pull/240))

- The Android voice quick sheet now includes [**Announce recording thread** and
  **Dictation environment**](docs/operator/clients/voice.md#audio-queue-and-recovery).
  Choose Quiet (the default), Everyday or Loud to adjust how much background
  sound keeps dictation open.
  The recording announcement switch also appears in **Settings → Voice**.
  ([#238](https://github.com/kcosr/sedes/pull/238))

- Android debug builds can [capture dictation audio and timing](docs/developer/diagnostics.md#android-voice-input-capture)
  for local analysis. Enable Voice input capture in Diagnostics and export a ZIP using the system file picker.

- **Settle** keeps finished threads in a separate sidebar section, newest settled
  first. Switch directly between Parked and Settled, or send a follow-up to
  bring a thread back to Active. On a sidebar stack, **More** offers Park,
  Unpark, Settle, and Unsettle when they apply. The confirmation shows which
  visible threads would change. See [stack actions](docs/user/organize-work.md#stack-related-rows).
  ([#230](https://github.com/kcosr/sedes/pull/230), [#231](https://github.com/kcosr/sedes/pull/231))

- Each Antigravity connection can now skip tool permission prompts for new
  threads. The default is off. Existing threads keep their saved choice and
  can switch policies from Thread actions after work settles. See
  [Antigravity tool permissions](docs/operator/backends/antigravity.md#tool-permissions).
  ([#225](https://github.com/kcosr/sedes/pull/225), [#226](https://github.com/kcosr/sedes/pull/226), [#239](https://github.com/kcosr/sedes/pull/239))

- Agents can find threads with unacknowledged completions or wake notices.
  Thread reads include the wake time, reason, and saved reminder for pending
  wake notices. See [Sedes tools](docs/user/provider-features.md#let-an-agent-use-sedes-tools).
  ([#224](https://github.com/kcosr/sedes/pull/224))

- Press Enter in the sidebar filter or choose **Search all threads** to find
  thread details and saved turn summaries across your projects, including
  archived threads. Summary matches open at their turns. Press Escape to clear
  the query and again to close search. A separate agent tool
  searches summaries within its granted scope. See
  [Search all threads](docs/user/organize-work.md#search-all-threads).
  ([#215](https://github.com/kcosr/sedes/pull/215))

- Turn on **Video support** in Android [Voice settings](docs/user/settings.md#voice).
  On a new GPT or default thread call, tap **Share camera** in either bar
  to send video immediately, even before speaking. The camera opens
  in picture-in-picture where supported. Android screenshots and screen
  recordings can include the camera preview. Closing the
  window stops video and leaves audio connected. Thread agents receive
  text only. To share while locked, enable **Keep sharing with screen off**
  before calling.
  ([#256](https://github.com/kcosr/sedes/pull/256), [#257](https://github.com/kcosr/sedes/pull/257), [#277](https://github.com/kcosr/sedes/pull/277))

- Choose **Intelligent delegation** under **Speech sent to thread** on
  Android or Electron to let the selected GPT model write a request using
  conversation context and any shared Android camera view. Existing choices
  stay in place. [Separate model charges apply](docs/operator/clients/voice.md#gpt-live-calls-on-android-and-electron).
  ([#256](https://github.com/kcosr/sedes/pull/256))

- **Realtime** calls on Android and Electron use GPT-Live-1.2. Open
  [**Settings → Voice → New call defaults**](docs/user/settings.md#voice) to choose
  **Call startup** and a **Call voice** for new GPT and default thread
  calls across devices. **Start quietly** is the new default. Choose
  **Greet me** for a brief hello or **Wait for my voice** for speech
  wake and optional standby. ([#277](https://github.com/kcosr/sedes/pull/277))
  Marin remains the default. Choose **Direct** (default), **Warm** or **Upbeat**
  under **Conversational tone**. All three keep replies brief.
  You can also change **Speech eagerness**,
  standby, the GPT model and reasoning effort, or default thread call settings.
  Low eagerness allows longer pauses, Medium is the default, and High
  encourages earlier replies. Tap the dollar amount on the Voice bar during
  a call to see estimated GPT-Live cost, active time and standby time.
  Turn off **Show call cost** to hide the amount on this device.
  Spoken requests use Send, Steer, or Queue in the device's default thread, and replies
  use the Live API's 500-token budget. Calls show **Call active** on connection
  and after waking, and **Call standby** when GPT-Live pauses. Standby can be
  turned off or set to 5–60 seconds, with 60 seconds as the default. Android
  defaults to the loudspeaker when no wired, USB, or
  call-capable Bluetooth device is available. It plays rising and falling call
  cues and supports ending a connected call with the headset Play/Pause button.
  The shared **Speech sent to thread** preference can include all new speech
  since the last delegation, including words spoken before a pause. Realtime
  calls disconnect after a configurable period without transcription, five
  minutes by default. The Voice bar identifies an inactivity disconnect, and
  Android plays the hangup cue when cues are enabled. Configure the
  [server-side OpenAI key](docs/operator/clients/voice.md#gpt-live-calls-on-android-and-electron)
  to enable it. ([#212](https://github.com/kcosr/sedes/pull/212), [#214](https://github.com/kcosr/sedes/pull/214), [#255](https://github.com/kcosr/sedes/pull/255), [#260](https://github.com/kcosr/sedes/pull/260))

- **Agent tool replies** lets GPT-Live accept several requests quietly. Enable
  the voice tools on the default thread to have the agent answer one or more
  requests, including from a later turn. The default is **Automatic replies**.
  Turn on **Acknowledge handoffs** to let GPT-Live acknowledge requests as it
  hands them off.
  See [GPT-Live calls](docs/operator/clients/voice.md#gpt-live-calls-on-android-and-electron).
  ([#216](https://github.com/kcosr/sedes/pull/216), [#217](https://github.com/kcosr/sedes/pull/217), [#221](https://github.com/kcosr/sedes/pull/221))

- Turn on **Answer casual questions in the call** to let GPT-Live handle
  casual conversation directly. Requests that need the default thread still
  go there. The setting defaults off and applies to new
  [GPT-Live calls](docs/operator/clients/voice.md#gpt-live-calls-on-android-and-electron).
  ([#220](https://github.com/kcosr/sedes/pull/220))

- Grant **Send voice update** to let a thread agent send a notice during your
  [active default-thread call](docs/operator/clients/voice.md#spoken-updates-from-agents).
  Sedes asks GPT-Live to relay the notice in its own words after the text
  reaches the call.
  ([#232](https://github.com/kcosr/sedes/pull/232), [#234](https://github.com/kcosr/sedes/pull/234))

- The Realtime Voice bar has separate start buttons on Android and Electron.
  Use the waveform for a GPT call with web search, or the handset for a call
  with the default thread. Voice settings offer GPT-6 Luna, GPT-6 Sol,
  GPT-6.1 Terra, and GPT-6.2 Sol with model-specific reasoning effort.
  Both calls use the red hangup handset.
  See [GPT-Live calls](docs/operator/clients/voice.md#gpt-live-calls-on-android-and-electron).
  ([#221](https://github.com/kcosr/sedes/pull/221))

- Antigravity threads show the lower of the weekly and five-hour remaining quota
  for the selected Gemini or Claude/GPT model family, including Gemini Orchestrator.
  Threads can share their profile’s quota with different tool settings such as `TMPDIR`. See
  [Antigravity account quota](docs/operator/backends/antigravity.md#account-quota).
  ([#210](https://github.com/kcosr/sedes/pull/210), [#211](https://github.com/kcosr/sedes/pull/211))

- Grant **Rename thread** to let an agent rename its own thread during a turn or another thread within its tool scope. See [thread renaming](docs/user/conversations.md#rename-a-thread).
  ([#209](https://github.com/kcosr/sedes/pull/209))

- Choose **Reply view** in the thread header or sidebar menu to show full replies or summaries by default for that thread. Existing threads follow the account default. See [turn summaries](docs/user/conversations.md#notify-a-thread-or-read-a-turn-summary).
  ([#195](https://github.com/kcosr/sedes/pull/195))

- Agent messages and automatic results show the sending thread’s title and full ID. Sends report **Submit**, **Steer**, or **Queue** on admission. Callback requests from one thread for the same recipient turn share one terminal report, with final answer text preferred. Use the send’s operation ID to read later messages in that turn with `thread.messages`.
  ([#182](https://github.com/kcosr/sedes/pull/182), [#293](https://github.com/kcosr/sedes/pull/293))

- **Quick settings** replaces the navigation bell. Open the sliders to pause notifications, route completed turns to a thread, or show summaries by default. Android and Electron also offer a voice switch that restores the device’s last Input or Speak mode.
  ([#180](https://github.com/kcosr/sedes/pull/180))

- Route selected notifications to a recipient thread and publish optional summaries on ended turns. The footer can show or play either version. Tapping **Notify** briefly shows a checkmark after delivery is accepted. Summary text renders the same Markdown as full replies and supports selection, copying, and highlighted question shortcuts. Filled icons mark bookmarked turns and the active Summary view. Android and Electron can announce events and read summaries in the background, with shared per-thread playback overrides and a reset in Voice settings. Summaries mode also reads the original reply when the summarizer explicitly selects it. To hear regular replies from a summarizer, select **Full replies** in its thread’s **Voice playback** menu. The menu appears in Input and Speak modes. Voice settings stay available on supported clients even when voice is Off. See [Notifications](docs/user/settings.md#notifications) and [turn summaries](docs/user/conversations.md#notify-a-thread-or-read-a-turn-summary).
  ([#179](https://github.com/kcosr/sedes/pull/179), [#180](https://github.com/kcosr/sedes/pull/180), [#181](https://github.com/kcosr/sedes/pull/181), [#201](https://github.com/kcosr/sedes/pull/201))

- Claude threads show remaining subscription quota under the composer. Fable
  threads show their matching weekly allowance. Open the bar for all reported
  windows and reset times. See [Claude account quota](docs/operator/backends/claude.md#account-quota).
  ([#174](https://github.com/kcosr/sedes/pull/174))

- Four separately granted agent tools support pinning threads, listing Groups,
  moving a thread into or out of a Group, and creating a Group with its first
  thread. Thread status and list include the Group ID and name, and thread
  list can filter to one Group or to ungrouped threads.
  [Sedes tools](docs/user/provider-features.md#let-an-agent-use-sedes-tools).
  ([#166](https://github.com/kcosr/sedes/pull/166))

- Choose **Park when done** or **Settle when done** to move a running thread
  after a successful turn. A Steer keeps the choice. Cancel or switch actions
  in the thread menu. Agents can also settle their own thread. This replaces
  **Park until done**, which hid the thread and silenced progress immediately.
  Use **Voice playback** to mute a running thread.
  See [Park quiet work](docs/user/organize-work.md#park-quiet-work).
  ([#170](https://github.com/kcosr/sedes/pull/170), [#254](https://github.com/kcosr/sedes/pull/254))

- Android and Electron can read Codex final answers and enabled progress updates
  while the agent writes. Responsive groups ready sentences starting at six
  words, Balanced at fifteen, and Natural prefers paragraph breaks. With
  **Both**, the device can announce the notification type and thread title
  while it waits for the message text. An opening such as “Yes.” stays with
  the following sentence when early delivery hands off to completed playback.
  Early playback defaults to Off.
  Skipping a progress update leaves later updates and the final answer eligible.
  [Voice settings](docs/operator/clients/voice.md#early-reply-playback).
  ([#165](https://github.com/kcosr/sedes/pull/165), [#169](https://github.com/kcosr/sedes/pull/169))

- Grant `thread.set_state` to let agents park, unpark, snooze, and wake threads
  within their tool scope. Thread status and list show the snooze deadline and
  reminder. See [Sedes tools](docs/user/provider-features.md#let-an-agent-use-sedes-tools).
  ([#163](https://github.com/kcosr/sedes/pull/163))

- Thread agents can manage execution environments, backends, variables,
  runtime lifecycle, tool-policy sets/defaults and other threads' or templates'
  tool settings through explicitly granted Sedes tools. Configuration edits
  preserve omitted settings, and authorized detail reads return literal variable
  values. See [agent-managed configuration](docs/operator/configuration.md#agent-managed-configuration)
  and [tool-policy delegation](docs/user/tool-policies.md#delegate-management-to-an-agent).
  ([#152](https://github.com/kcosr/sedes/pull/152))

- Copy a file path and line number directly from a file link in an agent reply.
  ([#147](https://github.com/kcosr/sedes/pull/147))

- Use **Command+Shift+P** or **Ctrl+Shift+P** to switch between the two most
  recently opened threads in the current client session.
  ([#144](https://github.com/kcosr/sedes/pull/144))

- Run Google Antigravity through ACP on local or persistent SSH/outbound
  execution hosts, with native history, streaming, permission decisions, model
  and native mode selection, Saved Agents, scoped Sedes tools, and background
  work tracking. Canceled permission requests recover from native execution
  receipts, and pending message reconciliation keeps current permissions
  answerable across resnapshots and reconnects. Permission-response recovery
  takes precedence over a blocked Steer, and Stop remains available during
  message recovery when the server permits it. Child cancellation and background
  completion require native terminal evidence. Unchanged history avoids repeated
  transcript processing, and native reads run outside the server event loop.
  Bound threads support Sedes-local titles that survive native rediscovery;
  Antigravity displays its official brand mark and reasoning effort labels such
  as **Extra High**. Codex Saved Agents use the same reasoning labels as threads.
  Upgrade Antigravity execution sidecars with the server for runtime capability **7**.
  See [Antigravity setup](docs/operator/backends/antigravity.md).
  ([#144](https://github.com/kcosr/sedes/pull/144), [#168](https://github.com/kcosr/sedes/pull/168), [#172](https://github.com/kcosr/sedes/pull/172))

- Enable **Highlight questions in agent replies** under **Settings > Appearance
  > Chat formatting** to show questions in completed replies and turn summaries
  in red, with a dotted underline below the letters.
  Select a question to open the editor with a red quote border. See
  [Appearance settings](docs/user/settings.md#appearance).
  ([#142](https://github.com/kcosr/sedes/pull/142), [#188](https://github.com/kcosr/sedes/pull/188))

- A **Chat width** icon beside **Find in thread** opens a slider for the
  transcript up to the available panel width. Reasoning and background work
  indicators align with the transcript. Each client remembers its preferred
  width locally. See
  [Adjust chat width](docs/user/conversations.md#adjust-chat-width).
  ([#140](https://github.com/kcosr/sedes/pull/140))

- Codex threads show a 2px colored account quota line that shrinks toward the
  center, matching the activity indicator's width at full quota. Both indicators
  use mirrored single-curve 18px tapers and matching insets from the rounded
  corners, with flat edges against the composer border and 2px of extra space
  below the buttons when quota is shown.
  The quota line and Accounts use green
  at 75% remaining, yellow at 50%, orange at 20%, and red below 20%, with
  delayed hover and tap quota details. Native quota
  readings refresh once every 30 seconds per enabled backend, including
  while clients are disconnected. See
  [account quota](docs/operator/backends/codex.md#account-quota).
  ([#138](https://github.com/kcosr/sedes/pull/138), [#139](https://github.com/kcosr/sedes/pull/139))

- Accounts show aligned banked-reset count badges, highlighted red when the
  next expiry is within three days or the reported expiry has passed. Exact
  dates remain in the tooltip and account details. See
  [provider accounts](docs/user/provider-features.md#check-provider-accounts-and-warnings).
  ([#132](https://github.com/kcosr/sedes/pull/132))

- Android recording quality can use Original PCM, High Opus, or Low bandwidth
  Opus with a supporting speech server. Binary uploads are negotiated per model;
  servers without the extension keep standard PCM/Base64. Existing voice settings
  are preserved. See [recording quality](docs/operator/clients/voice.md#recording-quality).
  ([#128](https://github.com/kcosr/sedes/pull/128))

- Pages automatically load new revisions while open. Use the lock beside refresh
  to hold the displayed revision; unlocking loads the latest one. See
  [page revisions](docs/user/html-previews.md#edit-and-compare-revisions).
  ([#127](https://github.com/kcosr/sedes/pull/127))

- Electron supports dictation, spoken replies, and Auto-listen through OpenAI or
  your own speech server while the app is running, with secure credential entry,
  microphone selection, and system certificate trust for HTTPS and secure
  WebSockets. Desktop recordings are session-only, with no background service or
  saved-recording recovery. See [Electron voice](docs/operator/clients/electron.md#voice).
  ([#125](https://github.com/kcosr/sedes/pull/125))

- Add a separate **Pi** backend for the installed stable Pi 1.4.0 or newer CLI
  on local or persistent SSH/outbound Linux/macOS hosts. It uses native configuration, MCP
  servers, code mode, and session history, with tool-access controls, durable
  input recovery, completed-turn forks, and opt-in
  [lifecycle diagnostics](docs/developer/diagnostics.md#native-pi-lifecycle-and-recovery-capture)
  on the server and sidecar. **Pi SDK** remains available; both
  backends can share session storage without importing duplicate threads. See
  [native Pi setup and limits](docs/operator/backends/pi-native.md). Pi 1.5.0 is
  qualified on Linux x64; newer stable releases remain available with an installation
  warning. Remote execution requires native Pi runtime capability **4**. The
  embedded Pi SDK remains pinned separately.
  ([#124](https://github.com/kcosr/sedes/pull/124), [#133](https://github.com/kcosr/sedes/pull/133))

- A **Home** button before **Quick settings** opens the configured default thread
  and reveals Chat. The connection indicator follows these buttons in reserved
  space, keeping the toolbar steady when connection status changes.
  ([#120](https://github.com/kcosr/sedes/pull/120))

- Client data reads and thread/application event streams now negotiate gzip,
  reducing transfer size while flushing live events promptly. Operators can
  disable it with `SEDES_CLIENT_RESPONSE_COMPRESSION=false`; see
  [client response compression](docs/operator/configuration.md#client-response-compression).
  ([#116](https://github.com/kcosr/sedes/pull/116))

- SSH and outbound environments compress eligible traffic in both directions
  by default. **Compress connection traffic** applies to future connections
  without interrupting active work. See
  [execution environment settings](docs/operator/configuration.md#execution-environments).
  ([#116](https://github.com/kcosr/sedes/pull/116))

- Settings → General can retry failed model requests once by sending an
  automatic Continue message after ten seconds across all backends and servers.
  If a Codex goal was active for the failed turn, retry resumes that goal instead,
  including turns Codex started automatically. Paused goals remain paused.
  Successful ordinary model feedback restores the allowance; a failed automatic
  follow-up stops retries until successful completion or new input. See
  [Error recovery](docs/user/settings.md#error-recovery).
  ([#113](https://github.com/kcosr/sedes/pull/113))

- Codex Speed now saves the preference for future Sedes turns and can apply it
  to the next eligible model step during a Sedes-started turn. The composer
  icon and menu checkmark show the saved preference, and active-turn controls
  remain available through history refreshes. Mobile controls do not
  show tooltips after tapping or dismissing the menu. Opt-in
  [diagnostics](docs/developer/diagnostics.md) explain Speed availability.
  See [Speed](docs/user/provider-features.md#speed) for Goal and subagent limits.
  ([#112](https://github.com/kcosr/sedes/pull/112), [#114](https://github.com/kcosr/sedes/pull/114))

- Voice diagnostics trace composer availability, recording routes, task and
  attachment counts, and draft save/delivery outcomes in the existing Copy log.
  See [voice send diagnostics](docs/developer/diagnostics.md#voice-send-and-composer-handoff)
  ([#109](https://github.com/kcosr/sedes/pull/109)).

- Dismiss runtime warning banners, including Codex MCP failures and Claude
  usage warnings. Repeated notices with identical text and severity retain one
  copy per thread; a new occurrence after dismissal can appear again. See
  [thread warnings](docs/user/provider-features.md#check-provider-accounts-and-warnings).
  ([#98](https://github.com/kcosr/sedes/pull/98))

- Mobile and touch inline **Fork from here** asks for confirmation before creating a
  thread. See [forking](docs/user/conversations.md#fork-from-a-completed-turn).
  ([#98](https://github.com/kcosr/sedes/pull/98))

- Reuse named Sedes tool policy sets across backends, with Account → Environment
  → Backend → Agent → Thread defaults and template selections. Apply a set to
  an existing thread and customize it before saving. Threads show the current
  named set or Custom; presentation edits retain the association. New threads,
  forks and same-settings copies retain independent policy snapshots.
  ([#96](https://github.com/kcosr/sedes/pull/96))

- Download the selected saved HTML page revision from the Pages panel on web,
  desktop, and Android. Images are embedded in one UTF-8
  HTML file; unsaved interaction state and Sedes host controls are excluded.
  See [page downloads](docs/user/html-previews.md#download-a-page).
  ([#92](https://github.com/kcosr/sedes/pull/92))

- Threads support multiple named recurring schedules and one-time reminders.
  Run on **This thread**, or **Fork** a fresh result each time, copying saved
  settings from drafts. Busy sources defer unsent work. Successful one-time
  reminders show no sidebar schedule icon and leave the collection once no
  result notice remains to dismiss, including after a later **Run now**; their
  conversations remain. A failed turn arriving after dismissal surfaces again;
  an interrupted turn, including **Stop**, is not a failure and shows a neutral
  notice. Existing automations migrate in place with their names, schedules,
  run history, and dismissed notices; on first start, one-time reminders that
  already succeeded with no notice left to dismiss leave the collection. A
  thread's **Automations** page lists only its own automations and links back
  to the thread; an automation's page names its thread and returns to wherever
  you opened it. See
  [automations](docs/user/tasks-and-automations.md#schedule-work-with-an-automation).
  ([#88](https://github.com/kcosr/sedes/pull/88))

- Published HTML pages can collect responses through Sedes's **Send** control.
  Responses go to the page's thread, queue while it is busy, and remain in
  compact single-row chat cards. Expand a card for the exact submitted text
  and saved page revision. See [Page responses](docs/user/html-previews.md#send-a-page-response).
  ([#83](https://github.com/kcosr/sedes/pull/83))

- While Android voice is listening on another thread, **Target this thread**
  switches the entire unsent recording to the viewed thread without restarting
  capture or changing queued replies. See
  [voice controls](docs/operator/clients/voice.md#targeting-and-controls).
  ([#82](https://github.com/kcosr/sedes/pull/82))

- Android voice combines speech with the current Chat draft when foreground on
  the recording's thread, including attachments and other context. Composer
  owns submission and recovery after accepting the speech, and keeps the sent
  message anchored as turn details arrive when Seek on Send is enabled. See
  [voice input](docs/operator/clients/voice.md).
  ([#81](https://github.com/kcosr/sedes/pull/81))

### Changed

- The [chat history rail](docs/user/conversations.md#navigate-the-chat-history-rail)
  shows agent messages and callback results in blue on desktop and mobile.
  On desktop, a caret marks the current message and previews identify the
  sender. Saved turns remain available in **Bookmarks**.
  ([#281](https://github.com/kcosr/sedes/pull/281))

- The [Voice sheet](docs/user/settings.md#voice) shows controls for the current
  mode. The repeat icon starts or toggles **Rearm after each send**. **Auto-send
  after silence** replaces **Keep listening by default** with the switch reversed.
  Existing preferences carry over. In **Settings → Voice**, expand a group to
  change device settings or shared call defaults. Drag a volume slider or tap
  its percentage to enter an exact value.
  ([#279](https://github.com/kcosr/sedes/pull/279))

- The sidebar hides disconnected threads and threads on offline hosts by
  default. Enable **View options → Show → Disconnected threads** to see them.
  ([#269](https://github.com/kcosr/sedes/pull/269))

- A confirmed [SSH host Stop](docs/operator/operations.md) pauses background
  checks across Sedes restarts. **Start** resumes automatic connections.
  **Disconnect** can now pause an offline outbound host without revoking its pairing.
  ([#269](https://github.com/kcosr/sedes/pull/269))

- [Steer and Queue](docs/user/conversations.md#work-with-queued-input) send
  compatible follow-ups and agent results together in order. Chat keeps
  each message separate with its selected thread references intact.
  **Stop** pauses waiting work. Press **Send** to
  resume, optionally adding a new message.
  ([#272](https://github.com/kcosr/sedes/pull/272))

- While a turn runs, you can [queue a follow-up and still send a Steer](docs/user/conversations.md#work-with-queued-input).
  Steers go first in the order they arrive. Queued messages keep their order
  for later turns. Update [remote Antigravity sidecars](docs/operator/backends/antigravity.md)
  with the server so Sedes can distinguish pending permissions from finished turns.
  ([#263](https://github.com/kcosr/sedes/pull/263))

- On Android and Electron, the microphone dot now appears when the device first
  detects speech and stays visible through pauses in that recording.
  ([#248](https://github.com/kcosr/sedes/pull/248))

- On mobile, the **Composer toolbar** placement for saved prompts puts the
  Prompts icon beside Skills. See
  [Use a saved prompt](docs/user/conversations.md#use-a-saved-prompt).
  ([#206](https://github.com/kcosr/sedes/pull/206))

- The composer shows the selected reasoning level alongside Model. Low through
  Maximum use colored bars, Ultra uses an orange network icon, and Persistent
  uses an indigo stopwatch.
  As space runs out, Tool access yields first where it appears, followed by
  the reasoning label, Reasoning, and Model. These settings are available
  under **Thread actions**. The bottom row uses wider spacing on touch and
  desktop layouts. During a run, the send arrow appears when the draft has
  content, with **Stop** at the right edge. Disabled Model and Reasoning
  selectors dim and keep their selected values visible. Disabled Reasoning keeps
  its tooltip without highlighting on hover.
  Skills and Codex Goal sit beside Attach, and Reply view and Steer/Queue
  follow Reasoning when the composer has room. In narrower panels,
  **Composer options** holds those controls and remembers whether you expand
  the row. In **Reply view**, **Use default** shows the inherited
  view. Quick menus open near their buttons, and the mobile model picker opens
  for browsing without bringing up the keyboard.
  See [conversation controls](docs/user/conversations.md#send-steer-queue-and-stop).
  ([#197](https://github.com/kcosr/sedes/pull/197), [#199](https://github.com/kcosr/sedes/pull/199), [#202](https://github.com/kcosr/sedes/pull/202), [#233](https://github.com/kcosr/sedes/pull/233), [#236](https://github.com/kcosr/sedes/pull/236))

- Server delivery diagnostics identify which thread and operation used the
  archive timeout budget. See [archive diagnostics](docs/developer/diagnostics.md#native-archive-synchronization).
  ([#196](https://github.com/kcosr/sedes/pull/196))

- The **Reply view** and **Voice playback** submenus appear at the end of each
  thread menu’s settings group, with the current choices beneath their labels.
  See [voice settings](docs/user/settings.md#voice).
  ([#195](https://github.com/kcosr/sedes/pull/195))

- The Android and Electron voice target pickers use the composer’s compact
  thread rows. They list the saved default first, the viewed thread next if
  distinct, and other available threads by most recent activity. The Android
  voice bar is blue when you’re viewing the chat you’re recording into or
  hearing from and red elsewhere. The color follows playback as the queue advances.
  See [voice controls](docs/operator/clients/voice.md#targeting-and-controls).
  ([#188](https://github.com/kcosr/sedes/pull/188), [#195](https://github.com/kcosr/sedes/pull/195))

- Published turn summaries arrive with the open thread and recover on reconnect. Earlier summaries load together and can be reused when returning to a thread. Opening a thread in Summary view displays a confirmed cached summary immediately or reserves its place while it loads. See [turn summaries](docs/user/conversations.md#notify-a-thread-or-read-a-turn-summary). ([#184](https://github.com/kcosr/sedes/pull/184))

- New approvals, input dialogs, and nonblocking questions bring Parked and
  Snoozed threads back to Active while you stay in your current chat. A pending
  request brings its thread back only once.
  [Park quiet work](docs/user/organize-work.md#park-quiet-work).
  ([#173](https://github.com/kcosr/sedes/pull/173))

- Snoozing a running thread keeps it snoozed when that submission completes
  successfully. The reply still appears as unread. Resolve pending input or
  approval before snoozing. See
  [Snooze work until later](docs/user/organize-work.md#snooze-work-until-later).
  ([#163](https://github.com/kcosr/sedes/pull/163))

- Sidebar thread detail cards are off by default. **Show thread detail cards**
  in **View options** applies across Timeline, State, and Flat list on this
  client. Stacks still open their member list on hover. See
  [sidebar organization](docs/user/organize-work.md#choose-a-sidebar-organization).
  ([#162](https://github.com/kcosr/sedes/pull/162))

- In the chat, pressing Command/Ctrl+Down on the last prompt now jumps to the
  latest output, like **Jump to latest**. Escape in a question prompt no
  longer stops the turn; use **Stop**. See
  [conversations](docs/user/conversations.md).
  ([#158](https://github.com/kcosr/sedes/pull/158))

- OpenCode on SSH and outbound hosts makes fewer host round trips before sending
  a message on an attached thread. With several attached threads, streamed text
  no longer waits up to a second behind another thread's idle update request.
  Model and Steer checks are unchanged; see
  [OpenCode settings](docs/operator/backends/opencode.md#conversations-and-settings).
  ([#154](https://github.com/kcosr/sedes/pull/154))

- Selecting chat text or tapping a highlighted question opens the quote
  editor with the quote directly above a two-row optional note and the
  **Add**, **Add & send**, **Copy**, and **Cancel** actions.
  The note field takes focus when the editor opens. Click or tap outside the
  editor to dismiss it.
  With the note field focused for a chat, file, or diff excerpt, press
  **Command+Shift+Enter** or **Ctrl+Shift+Enter** to add the excerpt and use
  the composer's current Send, Steer, or Queue action.
  Conversation excerpts in drafts and sent messages show a compact quote
  preview and expand to the full text. See
  [Context excerpts](docs/user/files-and-context.md#capture-an-exact-context-excerpt).
  ([#142](https://github.com/kcosr/sedes/pull/142), [#151](https://github.com/kcosr/sedes/pull/151))

- Claude uses Agent SDK **0.3.319**, tested through Claude Code **2.1.319**,
  with the existing stable **>=2.1.287** runtime floor and warnings for newer
  untested releases. New native startup failures have bounded diagnostics, and
  tools stopped while running retain their interrupted status with the latest CLI.
  See [Claude compatibility](docs/operator/backends/claude.md). ([#135](https://github.com/kcosr/sedes/pull/135))

- Packaged Sedes skills default task creation and review to the current thread.
  Individual native and CLI skills can be selected automatically for task
  requests; progressive skills remain explicit-only.
  ([#111](https://github.com/kcosr/sedes/pull/111))

- Published HTML documents now open in a thread-scoped **Pages** panel with
  move, resize, maximize, revision browsing, zoom, and downloads. Opening a page
  from chat shows its exact saved revision and fills the workbench. The page
  list opens the latest revision. The old dialogs are removed. This update
  resets saved device panel arrangements and sizes once and removes obsolete
  layout records. Thread terminal tabs remain.
  See [HTML previews](docs/user/html-previews.md).
  ([#110](https://github.com/kcosr/sedes/pull/110), [#148](https://github.com/kcosr/sedes/pull/148))

- Files, Changes, Usage, Terminals, and the question inbox use the shared
  controls and notices. Long paths keep the file name visible (the tooltip
  keeps the whole path); Browse/Changes, the Usage views, and Usage's chart
  choices are segmented controls and tabs with arrow keys; errors and stale
  states are toned notices with their actions beside them (the inbox's
  **Try again** is a real button, and a stale diff stays readable under
  **Refresh**); and empty panels offer **New terminal** or **Configure
  comparison**.
  ([#105](https://github.com/kcosr/sedes/pull/105))

- The Workpads list has the Tasks keyboard model (one tab stop, arrow keys,
  **Delete**, **F2**); its row actions are announced, name the workpad when
  they fail, and keep focus in the list, and a search with no match offers
  **Clear search**. Workpad autosave no longer repeats its sync state to
  screen readers, panel headers' unsaved and busy markers are read, and a
  terminal menu ✕ names what it does (**End** or **Remove**). See
  [workpads](docs/user/workpads.md).
  ([#104](https://github.com/kcosr/sedes/pull/104))

- Streaming replies, sidebar search and inventory updates do less work in the
  browser: a flush re-renders only the turn that changed, and search or other
  threads' updates no longer re-render the open thread.
  ([#100](https://github.com/kcosr/sedes/pull/100))

- Settings, Usage and Archived load on first use, which shrinks the initial
  bundle. If their code cannot be fetched, the view offers Try again and Reload.
  ([#100](https://github.com/kcosr/sedes/pull/100))

- Thread actions and recovery checks no longer slow down as mutation history
  grows: database migration **153** indexes mutation receipts by thread. Live
  thread streams validate and encode each update once for every viewer and keep
  less unusable reconnect history in memory.
  ([#99](https://github.com/kcosr/sedes/pull/99))

- The server sends the web client compressed (Brotli or gzip) and lets browsers
  cache content-hashed assets for a year; `index.html` is still revalidated on
  every load. The initial download drops from about 3.0 MB to 0.7 MB.
  ([#99](https://github.com/kcosr/sedes/pull/99))

- Parking threads keeps open Tasks attached without prompting for task handling,
  including stack parking. Archive task choices remain available. See
  [parking](docs/user/organize-work.md#park-quiet-work).
  ([#95](https://github.com/kcosr/sedes/pull/95))

- OpenCode uses the **2.3.0** SDK/schema profile, admitting current server,
  session, model and error metadata while retaining existing history, session
  statistics and usage accounting. Qualification extends through **2.3.0**;
  newer-than-tested stable runtimes still show an active advisory. See
  [OpenCode compatibility](docs/operator/backends/opencode.md).
  ([#93](https://github.com/kcosr/sedes/pull/93), [#123](https://github.com/kcosr/sedes/pull/123), [#134](https://github.com/kcosr/sedes/pull/134), [#176](https://github.com/kcosr/sedes/pull/176))

- Archiving and restoring Codex threads also updates their native archive state
  by default, while preserving local archive controls when a backend is missing
  or offline. Existing archives require a manual sweep; set
  `SEDES_CODEX_ARCHIVE_SYNC=false` to disable future native archiving. See
  [Codex archival](docs/operator/backends/codex.md#archiving-conversations).
  ([#85](https://github.com/kcosr/sedes/pull/85))

- Composer prompts support up to 16 thread references and 16 Task references.
  Thread mentions stay inline in the draft and sent message. Type **@** to
  search this project or all threads, or drop a sidebar thread at the insertion
  caret. The shared 256 KiB input budget still applies. See [thread references](docs/user/files-and-context.md#reference-another-thread)
  and [Task references](docs/user/tasks-and-automations.md#add-a-task-to-a-prompt).
  ([#83](https://github.com/kcosr/sedes/pull/83), [#171](https://github.com/kcosr/sedes/pull/171))

- Android playback **Stop** now releases the retained voice destination as well
  as clearing queued speech. The next recording honors an explicit choice or
  pinned default, then the viewed thread or normal fallback. See
  [voice controls](docs/operator/clients/voice.md#targeting-and-controls).
  ([#84](https://github.com/kcosr/sedes/pull/84))

- Android's idle voice bar uses **Target this thread** beside Start when its
  destination differs from the viewed thread or is missing, including pinned
  and explicit choices, without changing the saved default. Retained targets
  keep their release action, labelled **Release voice target** when no available
  thread is viewed; playback, headset, and notification Next are unchanged. See
  [voice controls](docs/operator/clients/voice.md#targeting-and-controls).
  ([#82](https://github.com/kcosr/sedes/pull/82), [#90](https://github.com/kcosr/sedes/pull/90))

- Chat draft text, speech, stashes, and restored queued input now use the same
  256 KiB UTF-8 limit. Text and materialized context share the existing input
  budget; attachment-file limits remain separate. Each thread can retain up to
  50 stashes and 8 MiB of serialized stash content; refusing another stash leaves
  the current draft intact. See [stashed prompts](docs/user/conversations.md#put-a-draft-aside-with-stashes).
  ([#81](https://github.com/kcosr/sedes/pull/81))

### Fixed

- Dragging a sidebar thread now previews only its title, without picking up
  other rows or the footer below it. You can see an outline on the front
  card of a stack that accepts the thread. Its current group stays unmarked.
  ([#288](https://github.com/kcosr/sedes/pull/288), [#289](https://github.com/kcosr/sedes/pull/289))

- In Speak mode, Android and Electron skip announcements, playback and
  Auto-listen for [blank replies](docs/operator/clients/voice.md#speech-text),
  including replies made up of zero-width spaces. Hands-free resumes
  listening immediately when a silent final reply arrives first.
  ([#283](https://github.com/kcosr/sedes/pull/283))

- Long conversations stay more responsive when a reply finishes. The composer
  and voice bar move into place faster when the Android keyboard opens or
  closes, especially while replies stream.
  Switching away from a large Chat also uses less memory and avoids a
  freeze when opening another panel.
  ([#280](https://github.com/kcosr/sedes/pull/280), [#286](https://github.com/kcosr/sedes/pull/286))

- Selecting text across message boundaries no longer makes the chat go
  blank or stop responding to swipes.
  ([#275](https://github.com/kcosr/sedes/pull/275))

- Large Codex threads spend less time processing command updates, reducing
  delays when switching threads. Terminal polls no longer trigger a full
  history reload.
  ([#274](https://github.com/kcosr/sedes/pull/274))

- Steers recover automatically after temporary failures. New Steers wake
  earlier retries. Codex skips a model lookup for messages without images
  and can [send a second copy after a lost reply](docs/user/conversations.md#send-more-than-one-steer).
  Unconfirmed Steers let later work proceed. You can retry a proven-unused
  agent result without copying it into your draft.
  ([#271](https://github.com/kcosr/sedes/pull/271))

- Upgrading a remote sidecar with an open [Antigravity session](docs/operator/backends/antigravity.md#sessions-and-lifecycle)
  no longer leaves other backends on that host blocked. After an interrupted
  upgrade, retry Antigravity Stop or Restart once the new service is verified.
  Update main and the sidecar together for recovery from lost release replies.
  ([#264](https://github.com/kcosr/sedes/pull/264))

- Claude progress updates now appear as assistant messages while Claude
  works and when you reopen a thread. Empty progress blocks stay hidden.
  ([#261](https://github.com/kcosr/sedes/pull/261))

- Brief audio interruptions on Android no longer end [Realtime calls or
  recordings](docs/operator/clients/voice.md). Spoken replies can resume after
  a pause of up to ten seconds.
  ([#259](https://github.com/kcosr/sedes/pull/259))

- Switching threads while a typed or [dictated message](docs/operator/clients/voice.md)
  is saving no longer leaves it unsent in the original thread’s composer.
  ([#258](https://github.com/kcosr/sedes/pull/258))

- [Archive](docs/operator/backends/codex.md#archiving-conversations) can now
  succeed after Force reset abandoned a message originally sent as Steer
  on an earlier remote Codex runtime. Retry Archive once the replacement
  runtime can confirm release.
  ([#253](https://github.com/kcosr/sedes/pull/253))

- [Codex Agent tools](docs/operator/backends/codex.md#agent-tools) now refresh
  after an idle thread’s Native tool selection changes, without restarting the
  daemon. If Codex retains a failed turn, Sedes explains when to retry the edit.
  ([#246](https://github.com/kcosr/sedes/pull/246))

- Overlapping [agent callbacks](docs/internals/agent-tools.md#durable-callback-lifecycle)
  can reach a running thread in order even when messages are queued or a
  Steer is in flight. Results try to steer even when the caller prefers Queue.
  ([#245](https://github.com/kcosr/sedes/pull/245), [#263](https://github.com/kcosr/sedes/pull/263))

- OpenCode locks now distinguish installations with the same configured IDs.
  Unrelated SSH logins no longer block owned OpenCode shutdown. Unix backend
  cleanup checks each managed process group, including members left after
  its leader exits. A crashed sidecar with complete records can be replaced
  after its groups clear. [Detached tools can survive a forced stop](docs/operator/operations.md#owned-backend-processes).
  ([#243](https://github.com/kcosr/sedes/pull/243))

- [Android dictation](docs/operator/clients/voice.md) silently tries once more
  when detected speech produces a blank transcript. This also works after
  spoken summaries and per-thread Full replies. A second blank or a no-speech
  timeout ends listening.
  ([#242](https://github.com/kcosr/sedes/pull/242))

- Switching a thread's model keeps a supported reasoning level. **Default**
  follows the new model. If the saved level is unavailable and the model
  has no allowed default, the picker asks you to choose a supported level.
  Finish any pending Claude, Pi or OpenCode model changes before upgrading
  and refresh open pickers afterward.
  See [composer settings](docs/user/conversations.md#send-steer-queue-and-stop).
  ([#237](https://github.com/kcosr/sedes/pull/237))

- Antigravity names unavailable settings and keeps unsent messages for
  correction without automatic retries. If the provider drops a saved mode
  such as Auto, choose a replacement on the same thread. A proven unsent
  first message can reuse its original session.
  See [Antigravity modes](docs/operator/backends/antigravity.md).
  ([#237](https://github.com/kcosr/sedes/pull/237))

- Android dictation now counts quieter words after speech starts, reducing
  early sends and mid-sentence transcription breaks. See
  [voice input timing](docs/operator/clients/voice.md#audio-queue-and-recovery).

- Local Codex can reconnect on demand after an idle external client fails to
  close gracefully and Sedes confirms the old socket has closed. Unconfirmed
  closure keeps the runtime fenced. See
  [Codex troubleshooting](docs/operator/backends/codex.md#troubleshooting).
  ([#235](https://github.com/kcosr/sedes/pull/235))

- Reduced main-thread SQLite and queue dispatch overhead across all backends by
  caching prepared statements in hot runtime repositories, using single-thread
  active-head lookups during queue and callback dispatch, batching queued-input
  and stash attachment hydration, and short-circuiting non-terminal queue
  transitions in the automation observer. Fixed `listActiveHeads` to preserve
  `immediate_submit_only` consistently with `findActiveHead` so uncertain
  immediate-submit heads reconcile cleanly when proven not accepted.
  ([#229](https://github.com/kcosr/sedes/pull/229))

- Paginated Codex threads return to idle immediately when a live turn finishes
  instead of waiting on an extra history read that could time out and force a
  full reload; older history still loads on demand, and the next Send confirms
  the thread is idle before starting a turn.
  ([#227](https://github.com/kcosr/sedes/pull/227))

- Sidecars use plain framing when the compressor produces an incomplete or
  structurally invalid zstd frame. Delivery diagnostics report the checksum
  boundary, retain more sender frames, and identify streamed Antigravity commands.
  See [delivery diagnostics](docs/developer/diagnostics.md).
  ([#222](https://github.com/kcosr/sedes/pull/222))

- Antigravity reads quota without a CLI version allowlist and keeps native
  conversations outside the quota process's temporary profile.
  See [Antigravity account quota](docs/operator/backends/antigravity.md#account-quota).
  ([#223](https://github.com/kcosr/sedes/pull/223))

- Antigravity history remains readable when a cleared native command has unusable arguments or a cleared system or execution-bound generic tool step has no payload. Cleared planner responses with matching executor receipts no longer keep the thread reconciling.
- Antigravity delivery diagnostics record the first failure in each thread
  observation gap, recovery, and provider handle closure.
  See [delivery diagnostics](docs/developer/diagnostics.md).
  ([#228](https://github.com/kcosr/sedes/pull/228))
- Archiving a released Codex thread now reconciles successful Steer receipts from earlier runtimes using the same exact acceptance checks as turn starts.

- Codex paginated history accepts item revisions and expanded turn metadata.
  Opening the managed TUI during a reply preserves text already streamed to
  chat. Account notifications accept the new Enterprise plans. See
  [Codex version compatibility](docs/operator/backends/codex.md#version-compatibility).
  ([#213](https://github.com/kcosr/sedes/pull/213), [#235](https://github.com/kcosr/sedes/pull/235), [#255](https://github.com/kcosr/sedes/pull/255))

- Antigravity threads return to idle after Stop withdraws a Steer and a later message finishes.
  ([#208](https://github.com/kcosr/sedes/pull/208))

- Codex retries temporary history read failures after a reconnect so a running thread can deliver its completion callback with all thread views closed.
  ([#207](https://github.com/kcosr/sedes/pull/207))

- **Turn completed → Send to thread** now forwards each separate reply Claude writes after a background subagent finishes, including when every client is closed. The recipient can summarize that reply in the source thread. See [notification settings](docs/user/settings.md#notifications).
  ([#205](https://github.com/kcosr/sedes/pull/205))

- Keep reopened threads at the latest reply as history catches up, summaries
  load, or diagrams and other reply content finish rendering. Scrolling away
  keeps your reading position.
  ([#200](https://github.com/kcosr/sedes/pull/200), [#203](https://github.com/kcosr/sedes/pull/203))

- Antigravity Steers stay **Steering** while the provider is busy, even across a
  turn boundary. A long-running prompt no longer pauses the queue with a
  reconciliation warning. Upgrade Antigravity sidecars with the server. See
  [sending more than one Steer](docs/user/conversations.md#send-more-than-one-steer).
  ([#198](https://github.com/kcosr/sedes/pull/198))

- Mobile transcript selection actions wait one second after the selection settles, giving you more time to adjust the selection before the quote editor opens. See [turn summaries](docs/user/conversations.md#notify-a-thread-or-read-a-turn-summary).
  ([#195](https://github.com/kcosr/sedes/pull/195))

- Antigravity Stop can finish and the next message can be sent when the thread
  contains a timer canceled before its first firing. Upgrade remote execution
  sidecars with the server to apply this fix. See [Antigravity sessions and lifecycle](docs/operator/backends/antigravity.md#sessions-and-lifecycle).
  ([#194](https://github.com/kcosr/sedes/pull/194))

- You can rename a thread while it is running, even when its activity changes
  during the save. Rename errors and unconfirmed saves appear in a dialog.
  See [Rename a thread](docs/user/conversations.md#rename-a-thread).
  ([#190](https://github.com/kcosr/sedes/pull/190))

- Creating a thread stack or moving a thread into an existing stack updates the
  sidebar without waiting for unrelated backend health checks during ordinary moves.
  ([#189](https://github.com/kcosr/sedes/pull/189))

- On Android, the sidebar stays open while you choose a voice target, record, or
  send speech. Tap the voice bar’s title, status, or empty space to open its thread.
  See [voice controls](docs/operator/clients/voice.md#targeting-and-controls).
  ([#187](https://github.com/kcosr/sedes/pull/187))

- Claude Archive can reconnect to the existing sidecar if the connection closes
  during its initial check. An idle thread can then be archived from the sidebar
  without opening it first. Running work and unverified output still block Archive.
  See [Claude session ownership](docs/operator/backends/claude.md#topology-and-ownership).
  ([#186](https://github.com/kcosr/sedes/pull/186))

- Archive can now recover an accepted Codex turn start after its remote runtime
  has been replaced. Unknown delivery or conflicting proof keeps the thread visible.
  See [Codex archive behavior](docs/operator/backends/codex.md#archiving-conversations).
  ([#185](https://github.com/kcosr/sedes/pull/185))

- Quick settings gives the “Send completed turns to thread” label more room
  on phones. ([#185](https://github.com/kcosr/sedes/pull/185))

- Saving a thread title no longer flashes a waiting message in the header or sidebar.
  ([#183](https://github.com/kcosr/sedes/pull/183))

- Archive and Rename now finish from the sidebar even when a different chat is
  open. Archive saves retained backend updates first, and Rename keeps an
  unconfirmed edit available to check after a lost reply. Codex Archive can
  verify an idle thread on its existing remote connection or with Goals disabled.
  See [organizing threads](docs/user/organize-work.md#archive-finished-work).
  ([#177](https://github.com/kcosr/sedes/pull/177), [#178](https://github.com/kcosr/sedes/pull/178))

- OpenCode threads can stream replies and reopen saved history when OpenCode
  reports the first-token timestamp. See [OpenCode compatibility](docs/operator/backends/opencode.md).
  ([#176](https://github.com/kcosr/sedes/pull/176))

- Stopping a paired outbound host waits for the sidecar process to exit after
  its management socket closes, so Settings can confirm the original Stop request.
  ([#176](https://github.com/kcosr/sedes/pull/176))

- Compatible sidecars can upgrade automatically after Antigravity verifies
  settled native work and acknowledges outcomes already recorded by Sedes, or when an external
  OpenCode attachment can close safely. The external daemon keeps running.
  Settings identifies resources that still block replacement. See
  [persistent remote services](docs/operator/operations.md#persistent-remote-services).
  ([#175](https://github.com/kcosr/sedes/pull/175))

- Claude threads keep the name you set in Sedes across daemon restarts and
  workspace refreshes, including names set before the first message. On upgrade,
  Sedes restores the last successful rename when its record is still available.
  ([#167](https://github.com/kcosr/sedes/pull/167))

- Codex can finish a continuously observed reply without rereading older
  turns. A slow history check no longer cuts off the opening sentence and
  starts the same reply again. A steered turn with several accepted inputs
  shares one completion publication. Deferred voice actions wait for the
  correct reply to drain, including when early playback is Off.
  ([#165](https://github.com/kcosr/sedes/pull/165))

- Codex can refresh saved threads with MCP tool results and display live tool
  activity and elicitation. The sidecar rejects unsupported
  interactions before they can block cleanup. Late completions and resume
  status hints preserve newer active work.
  ([#164](https://github.com/kcosr/sedes/pull/164))

- After a server restart, threads whose recent turn kept running or finished
  while the server was down show their spinner or unread dot without being
  opened. Sedes reopens them in the background once it is ready; Pi SDK
  threads still update when opened. See
  [agent activity](docs/user/conversations.md#read-agent-activity).
  ([#157](https://github.com/kcosr/sedes/pull/157))

- Replies that continue without a new prompt, such as Claude's reply after a
  background task finishes, can be bookmarked; the Bookmarks list labels them
  with the reply.
  ([#156](https://github.com/kcosr/sedes/pull/156))

- Native Pi threads can be renamed while a turn is running, matching the other
  backends. See [native Pi controls](docs/operator/backends/pi-native.md#conversation-controls-and-history).
  ([#155](https://github.com/kcosr/sedes/pull/155))

- Provider Pulse Antigravity accounts show the Antigravity icon in the sidebar
  usage menu instead of a generic letter.
  ([#153](https://github.com/kcosr/sedes/pull/153))

- Complete shared backend documentation for Antigravity, OpenCode, and native
  Pi, including history ownership, remote tools, setup, and feature limits.
  Distinguish native Pi from Pi SDK throughout the affected guides.
  ([#149](https://github.com/kcosr/sedes/pull/149))

- Copying highlighted chat text with the keyboard shortcut skips the quote
  editor for that selection.
  ([#146](https://github.com/kcosr/sedes/pull/146))

- Antigravity quota failures settle the turn even when the CLI appends a
  separate error notice. Stop and Send recover when a quota-failed subagent
  sends no completion message of its own and native records confirm that
  the parent processed Antigravity’s failure notice and the work ended.
  Recoverable tool errors let the agent keep working.
  Reattaching preserves pending approvals, and Send reflects a prompt still
  waiting for background work. The reference CLI is 1.5.18 and the minimum
  remains 1.5.14.
  ([#144](https://github.com/kcosr/sedes/pull/144), [#168](https://github.com/kcosr/sedes/pull/168), [#172](https://github.com/kcosr/sedes/pull/172))

- Accepted Steers remain visible until their matching message arrives. Force
  Reset and queue withdrawal clear stale Steer cards across clients and release
  draft autosave even after missed queue updates or late responses.
  ([#144](https://github.com/kcosr/sedes/pull/144))

- Local Sedes tools use the actual listener address when the server selects an
  ephemeral port with `PORT=0`, including restored backends during startup.
  ([#144](https://github.com/kcosr/sedes/pull/144))

- Linux and macOS sidecars can restart on the same boot after a crash before
  any owned process launch. Codex stdio now reports why a native-store lock
  blocks startup and preserves the store while its operator checks for other
  writers. See [sidecar recovery](docs/operator/operations.md#persistent-remote-services)
  and [Codex stdio store recovery](docs/operator/backends/codex.md#stdio-store-recovery).
  ([#145](https://github.com/kcosr/sedes/pull/145))

- Larger Claude threads reopen after idle eviction or reconnection without
  repeatedly expiring their history snapshot. Update execution sidecars with
  the server. See [Claude troubleshooting](docs/operator/backends/claude.md#troubleshooting).
  ([#141](https://github.com/kcosr/sedes/pull/141))

- Inline image and diagram previews fit without repeatedly showing and hiding
  scrollbars at fractional display scales, which could shake the conversation.
  ([#140](https://github.com/kcosr/sedes/pull/140))

- Claude's **New with same settings** action no longer fails when the source
  thread loads or refreshes its runtime status during creation. Concurrent
  edits to the chosen settings still reject the copy.
  ([#137](https://github.com/kcosr/sedes/pull/137))

- Restoring an archived thread while viewing it now updates the conversation
  controls without requiring a page refresh.
  ([#132](https://github.com/kcosr/sedes/pull/132))

- Remote backends recover after their sidecar is replaced, for example after
  the host container restarts, without restarting Sedes or the backend. Open
  Pi, Codex and Antigravity threads reattach once the replacement is ready, and
  an open Pi thread also reattaches after an SSH reconnect. Threads with active
  or interrupted work, unresolved input or actions, background work, or
  unproven cleanup stay fenced until reviewed and restarted, as does a Pi
  session whose killed process left its writer marker. Sidecar management
  recognizes idle native Pi runtimes for automatic upgrades. See
  [Pi recovery](docs/operator/backends/pi-native.md#ownership-reconnect-and-recovery),
  [Codex runtime lifetime](docs/operator/backends/codex.md#sedes-owned-stdio),
  and [Antigravity remote runtime](docs/operator/backends/antigravity.md).
  ([#130](https://github.com/kcosr/sedes/pull/130),
  [#159](https://github.com/kcosr/sedes/pull/159),
  [#160](https://github.com/kcosr/sedes/pull/160),
  [#161](https://github.com/kcosr/sedes/pull/161))

- Android High and Low bandwidth dictation finish correctly on codecs that do
  not emit an extra packet at the end of a recording, including automatic
  segment submission. ([#128](https://github.com/kcosr/sedes/pull/128))

- Ordinary messages sent from another device now load in the conversation
  without briefly showing queue controls or a disabled-Steer explanation.
  Content-loading failures offer a retry that does not resend the message.
  ([#126](https://github.com/kcosr/sedes/pull/126))

- Empty and blocked input queues avoid unnecessary provider history reads.
  Native Pi verifies model and thinking changes against fresh state and preserves
  healthy sidecar connections during cleanup. Early process exits remain
  visible to reconnecting observers. Backend Stop/Restart can recover
  failed cleanup while retaining ownership safeguards. Inactive imported
  OpenCode threads can be archived even when old history lacks a completion
  marker. See [native Pi controls](docs/operator/backends/pi-native.md#conversation-controls-and-history)
  and [OpenCode thread behavior](docs/operator/backends/opencode.md).
  ([#124](https://github.com/kcosr/sedes/pull/124))

- OpenCode remote threads recover promptly when the sidecar observation journal
  changes, preserving uncertain input outcomes. Update server and sidecar
  together; see [OpenCode recovery](docs/operator/backends/opencode.md#recovery-and-limits).
  ([#123](https://github.com/kcosr/sedes/pull/123))

- OpenCode viewed-image checks recognize image-prefixed model modalities and
  honor the resolved xAI provider's GIF exclusion, preventing omitted GIFs from
  being shown as captured. See [OpenCode images](docs/operator/backends/opencode.md#images-and-compaction).
  ([#123](https://github.com/kcosr/sedes/pull/123))

- OpenCode's confirmed replies now arrive under Final and completed tool-call
  commentary under Provisional. **Turn progress** can announce that commentary
  after its tools settle, while the turn continues. Select Final for completion
  replies and Provisional to include commentary there too, instead of relying
  on Unclassified alone; notification scripts should read those sections too.
  See [response selection](docs/operator/configuration.md#notification-scripts)
  and [voice playback](docs/operator/clients/voice.md).
  ([#122](https://github.com/kcosr/sedes/pull/122))

- Claude replies triggered by background task completion settle their own turn,
  restoring response controls when the session becomes idle. ([#119](https://github.com/kcosr/sedes/pull/119))

- Embedded Page previews initialize while browser painting is paused, preventing
  valid offscreen previews from failing until **Retry preview** is tapped.
  ([#118](https://github.com/kcosr/sedes/pull/118))

- Loading earlier Codex history stays available as the active turn advances,
  while replacement history and daemon generations still invalidate stale reads.
  ([#117](https://github.com/kcosr/sedes/pull/117))

- Usage combines redundant refreshes, avoids repeated aggregation scans, and
  loads only the requested report sections or filter choices.
  ([#115](https://github.com/kcosr/sedes/pull/115))

- The Codex skill picker refreshes available skills through the app-server
  without reloading the model catalog. Fork indicators use a consistent
  orientation, and desktop task indicators align with the title on rows that
  include a scope or location.
  ([#111](https://github.com/kcosr/sedes/pull/111))

- Foreground voice Send continues in its original thread after switching threads,
  combining speech with that thread's saved draft and uploaded attachments. While
  Tasks, Files, or another workspace panel is open, voice still sends the current
  thread's composer text, tasks, and other context together. See
  [voice input](docs/operator/clients/voice.md)
  ([#108](https://github.com/kcosr/sedes/pull/108), [#109](https://github.com/kcosr/sedes/pull/109)).

- On phones and touch screens, text inputs (searches, renames, filters, the
  terminal command line, and interaction prompts) are 16px so iOS no longer
  zooms the page on focus; the composer is unchanged. Files tabs, Changes
  toolbars, diff headers, and changed-file rows, and small controls in Tasks,
  Workpads, voice, and Usage, take touch-sized targets, so a near miss on the
  voice card's chevron opens the thread picker rather than the thread.
  ([#105](https://github.com/kcosr/sedes/pull/105))

- Usage chart and heatmap readouts stay on screen after a tap instead of
  vanishing as the finger lifts, the heatmap can be read with the arrow keys,
  and its readout is announced to screen readers. With usage turned off, the
  Usage page explains how the operator enables it; the empty state now names
  OpenCode among the recorded backends.
  ([#105](https://github.com/kcosr/sedes/pull/105))

- Deleting a Files review comment or discarding a saved voice dictation asks
  for confirmation, and leaving **Settings → Notifications** with unsaved
  edits asks before discarding them. See
  [saved dictation](docs/operator/clients/voice.md).
  ([#104](https://github.com/kcosr/sedes/pull/104))

- A rendering failure no longer blanks the app: a transcript message shows
  **Try again** in its place, a failing panel offers **Reload panel** while
  Chat keeps working, and the app offers **Try again**, **Reload** and **Copy
  details**. A failed Workpads, **Tool clients** or **Paired clients** load
  offers **Try again** in place instead of a false empty state or an app
  reload, and Files Browse with no open file offers **Browse files**.
  ([#104](https://github.com/kcosr/sedes/pull/104))

- Execution sidecar sessions stay open through bursts of small frames, late
  Files watch events, aborted writes, and slow runtime bodies. Agent tools and
  the shell accept a filesystem-root workspace root (`/`, `C:\`). Service
  receipts and Windows IPC keys are written atomically.
  ([#103](https://github.com/kcosr/sedes/pull/103))

- `sedes` and `sedes mcp` no longer crash on a bodyless HTTP reply. Malformed
  tool IDs or input over a transport limit report `invalid_input`, and only
  one option per command may read stdin (`-`).
  ([#103](https://github.com/kcosr/sedes/pull/103))

- Electron no longer raises a main-process error when it quits during an SSH
  connect, and still waits for connection cleanup. Managed Local keeps one
  saved credential and reports keyring guidance when secure storage is
  unavailable. See [Electron](docs/operator/clients/electron.md#connection-credentials).
  ([#103](https://github.com/kcosr/sedes/pull/103))

- Composer drafts are saved when you close, reload, or leave the page or
  background the Android app, except edits made while an earlier save is still
  in progress. A failed draft save retries without another keystroke. A failed
  attachment upload no longer holds back later files,
  pasting a copied file no longer inserts its name or path, and Safari's
  IME-confirming Enter no longer sends. See
  [Build a prompt](docs/user/conversations.md#build-a-prompt).
  ([#102](https://github.com/kcosr/sedes/pull/102))

- Tasks: quick actions in a row on one task, such as Pin then Backlog, no
  longer fail as "changed elsewhere"; retrying an add or paste whose response
  was lost no longer creates the Task twice; and Escape restores a maximized
  layout from Tasks.
  ([#102](https://github.com/kcosr/sedes/pull/102))

- Find in thread stays on its match while a reply streams. Files compare keeps
  each root's selected review and no longer leaves **Start review** stuck on
  "Loading…". Sidebar thread shortcuts (Mod+1–9, Mod+Shift+↑/↓) no longer
  switch threads behind an open dialog.
  ([#102](https://github.com/kcosr/sedes/pull/102))

- The server no longer exits or hangs after rare failures: a client resetting
  a refused terminal or outbound-host WebSocket upgrade, storage failing while
  a terminal records history (only that terminal fails), a late Codex TUI
  launch that cannot be closed, or a provider runtime closing while a thread
  opens. Upgrade requests for unknown paths now get a 404 and are closed.
  ([#101](https://github.com/kcosr/sedes/pull/101))

- Threads with very large snapshots no longer reload and disconnect when a
  small update follows a replacement on a slow connection. Exiting a terminal
  shell while a mobile keyboard closes no longer drops the viewer with a
  protocol error. Files change watching runs at most one Git metadata check
  per short interval during installs and builds.
  ([#101](https://github.com/kcosr/sedes/pull/101))

- Deleting a Task that a force reset promoted now reports a conflict instead
  of an internal server error. See [Tasks](docs/user/tasks-and-automations.md).
  ([#101](https://github.com/kcosr/sedes/pull/101))

- Android voice holds queued playback while foreground dictation is saved and
  submitted through the composer, so a newly accepted message suppresses the
  older reply on that thread before it starts speaking. See
  [voice input](docs/operator/clients/voice.md).
  ([#97](https://github.com/kcosr/sedes/pull/97))

- Restore supported OpenCode reasoning-effort choices after native model
  catalog validation. See [OpenCode settings](docs/operator/backends/opencode.md#conversations-and-settings).
  ([#94](https://github.com/kcosr/sedes/pull/94))

- OpenCode pending forms stay visible during concurrent history refreshes, and
  answered forms cannot reappear from an older interaction read.
  ([#93](https://github.com/kcosr/sedes/pull/93))

- Codex conversations accept native moderation, completion-token,
  executor-environment and audio-reference metadata without losing streaming or
  history. Native metadata adds no audio playback or extra-executor authority;
  file-backed generated images remain unavailable. See
  [Codex compatibility](docs/operator/backends/codex.md#version-compatibility).
  ([#91](https://github.com/kcosr/sedes/pull/91), [#129](https://github.com/kcosr/sedes/pull/129), [#131](https://github.com/kcosr/sedes/pull/131), [#136](https://github.com/kcosr/sedes/pull/136))

- Codex cold resume restores the saved model and reasoning effort so a stale
  native configuration cannot silently replace the selected effort. Restored threads
  and forks retain the source's saved provider and validate its model, reasoning,
  and Speed after the native default changes. Start a new thread to use the new
  default provider. Disallowed saved settings stay unresolved until repaired. See
  [Codex execution settings](docs/internals/codex-thread-execution-settings.md).
  ([#131](https://github.com/kcosr/sedes/pull/131), [#136](https://github.com/kcosr/sedes/pull/136))

- Codex threads keep model, reasoning, Speed, and permissions editable between
  runs while automations remain enabled. Same-thread automation uses current
  thread settings; active-work and recovery safeguards remain in place. See
  [Codex settings](docs/user/provider-features.md#speed).
  ([#90](https://github.com/kcosr/sedes/pull/90))

- Sidebar cards no longer repeat the same scheduled run or snooze wake time on
  both lines, or add a draft label beside the existing draft icon. Distinct
  deadlines and status context remain visible.
  ([#89](https://github.com/kcosr/sedes/pull/89))

- Codex advisory metadata no longer forces conversation history reloads.
  Completion replay and already-active inventory wakes avoid unchanged
  publications, and thread-summary reads reuse prepared SQL statements.
  ([#89](https://github.com/kcosr/sedes/pull/89))

- Automation delivery reconciles saved acceptance despite UI publication
  failures or dispatch timing races. Stopping a turn preserves its Interrupted
  history without leaving the automation in flight or resending its input.
  ([#88](https://github.com/kcosr/sedes/pull/88))

- Automation pages share aligned headings, readable schedule descriptions,
  distinct Finished icons, and compact phone save controls. Removed reminders
  keep their name when known, and navigation avoids repeating the same thread
  or destination. ([#88](https://github.com/kcosr/sedes/pull/88))

- macOS preview packages ad hoc sign Sedes and its helpers with their bundle
  identities, fixing Local Network connections that failed when launched from
  Finder. Package verification rejects mismatched or incomplete signatures.
  ([#86](https://github.com/kcosr/sedes/pull/86))

- Native Windows Codex executable discovery, linked-worktree discovery, and
  workspace search results use the execution host's path conventions. Windows
  downloads and file links also reject final symbolic links consistently.
  Windows outbound Files admit nested roots and discover viewed images using
  native containment checks while rejecting paths outside the allowed roots.
  Native process and file helpers use built-in Windows PowerShell modules even
  when launched from PowerShell 7.
  Rebuild the server, Windows execution sidecars, or Electron Managed Local
  where these operations run; upgrade retained sidecars when their work can
  safely be stopped. See [native host validation](docs/operator/outbound-hosts.md#native-support-and-validation-limits).
  ([#87](https://github.com/kcosr/sedes/pull/87))

- Windows source checkouts preserve required generated-file line endings, and
  browser-test servers close gracefully through IPC before forced cleanup.
  Full Electron verification releases its native PTY probe after success or
  failure and requests graceful Windows server shutdown through parent IPC.
  See [native Windows verification](docs/developer/development.md#native-windows).
  ([#87](https://github.com/kcosr/sedes/pull/87))

- Windows terminals release owned PTY resources after shell exit without
  repeated cleanup calls and report cleanup failures in their exit status.
  Windows terminal journals recover incomplete trailing writes without a
  read-only file-flush failure. Notification scripts accept native Windows
  executable paths and clean up their owned descendants on exit or timeout.
  Rebuild the Windows server or execution sidecar before its next safe restart.
  ([#87](https://github.com/kcosr/sedes/pull/87))

- Sending an inline Page response exits preview interaction mode and returns
  focus to the chat controls.
  ([#85](https://github.com/kcosr/sedes/pull/85))

- Old threads can be archived when their backend is no longer registered.
  Unavailable saved conversations no longer appear active to archive and bulk
  Park controls; active work and unresolved operations still block those actions.
  ([#85](https://github.com/kcosr/sedes/pull/85))

- An agent `thread send` with `callback: true` whose target input fails or is
  cancelled before acceptance releases its callback, so neither thread stays
  blocked from archive or snooze. See
  [agent tools](docs/internals/agent-tools.md#durable-callback-lifecycle).
  ([#107](https://github.com/kcosr/sedes/pull/107))

- Queued input resumes when a Stop is later proven not applied, instead of
  waiting on an idle thread for an unrelated event. A prompt the provider
  withdraws during a transcript refresh no longer stays pending, and Pi
  extension dialogs honor their `signal` and `timeout` options. See
  [Pi capabilities](docs/operator/backends/pi.md#topologies-and-capabilities).
  ([#107](https://github.com/kcosr/sedes/pull/107))

- Workpads on a discarded unfinished fork move to its project, like its Tasks,
  instead of disappearing. Long-lived threads stay bounded: queue projections no
  longer reread a thread's whole input history, resident Pi and Codex handles
  cap their operation receipts, and a persistent Claude query keeps accepting
  approvals and input past 16,384 of them (upgrade remote sidecars). See
  [Claude runtimes](docs/operator/backends/claude.md).
  ([#107](https://github.com/kcosr/sedes/pull/107))

### Removed

## [0.2.0] - 2026-10-14

### Breaking Changes

- Codex app-servers and managed TUI commands require **0.162.1 or newer** on
  every execution host. Rebuild the server, execution sidecars, and Electron
  Local together for the updated generated protocol profile. See the
  [Codex upgrade requirements](docs/operator/backends/codex.md).
  ([#73](https://github.com/kcosr/sedes/pull/73))

- Upgrade browser and packaged clients together with the server for client
  protocol **155**. Rebuild and upgrade execution sidecars and local workers
  for agent-tool CLI/relay protocol **6** and OpenCode MCP protocol **4**;
  older compiled runtime contracts are rejected. Notification scripts now use
  payload version **5**: update separately copied hooks with the server and
  review Script/Voice event and reply-phase settings.
  ([#9](https://github.com/kcosr/sedes/pull/9), [#10](https://github.com/kcosr/sedes/pull/10), [#12](https://github.com/kcosr/sedes/pull/12), [#15](https://github.com/kcosr/sedes/pull/15), [#17](https://github.com/kcosr/sedes/pull/17), [#38](https://github.com/kcosr/sedes/pull/38), [#44](https://github.com/kcosr/sedes/pull/44), [#45](https://github.com/kcosr/sedes/pull/45), [#73](https://github.com/kcosr/sedes/pull/73), [#75](https://github.com/kcosr/sedes/pull/75), [#77](https://github.com/kcosr/sedes/pull/77), [#78](https://github.com/kcosr/sedes/pull/78))

- Claude requires Claude Code **2.1.287 or newer** on every execution host
  and uses Agent SDK 0.3.296 (tested with Claude Code 2.1.296). See the
  [Claude upgrade requirements](docs/operator/backends/claude.md).
  ([#29](https://github.com/kcosr/sedes/pull/29), [#78](https://github.com/kcosr/sedes/pull/78))

- Back up the full state directory before upgrading: database migrations are
  one-way. Existing locations are grouped into projects, and location-owned
  Tasks and Workpads move to their projects. Review **Settings → Projects**
  after upgrading; saved work in removed locations becomes visible while its
  project remains active. Follow the [backup and upgrade guide](docs/operator/operations.md).
  ([#8](https://github.com/kcosr/sedes/pull/8), [#33](https://github.com/kcosr/sedes/pull/33), [#34](https://github.com/kcosr/sedes/pull/34), [#53](https://github.com/kcosr/sedes/pull/53))

- Task and Workpad APIs use `project` scope instead of `workspace` and
  `move_to_project` instead of `move_to_workspace`. Use `GET /api/projects`
  instead of `GET /api/workspaces`; opening a location requires a project
  assignment. Refresh agent-tool descriptions and list cursors, and restart
  retained native MCP sessions. Read Tasks again before retrying pre-upgrade
  mutations whose replies were lost. Completed Tasks can no longer be pinned
  or backlogged; existing completed Tasks are unpinned.
  ([#33](https://github.com/kcosr/sedes/pull/33), [#34](https://github.com/kcosr/sedes/pull/34), [#39](https://github.com/kcosr/sedes/pull/39))

- Reconfigure Android voice after upgrading: older preferences and default
  thread selections reset. Device speech keys and version-2 saved dictation
  remain; older per-connection keys are removed and older recording manifests
  cannot resume. Self-hosted speech servers must advertise per-model
  `realtime` capabilities; hosted recognition uses supported base model IDs.
  See [voice setup](docs/operator/clients/voice.md).
  ([#49](https://github.com/kcosr/sedes/pull/49), [#51](https://github.com/kcosr/sedes/pull/51), [#53](https://github.com/kcosr/sedes/pull/53), [#55](https://github.com/kcosr/sedes/pull/55), [#67](https://github.com/kcosr/sedes/pull/67), [#68](https://github.com/kcosr/sedes/pull/68))

- Automation run resolution returns `{ run, automation }`; update scripts
  reading that API response. The thread inventory API no longer accepts
  `remind`. ([#58](https://github.com/kcosr/sedes/pull/58), [#61](https://github.com/kcosr/sedes/pull/61))

### Added

- Agents can show PNG, JPEG, GIF, and WebP image files directly in chat with
  `image.show`. Sedes retains the captured image after its source changes or
  disappears; enable **Show image** in the thread’s **Images** tools.
  ([#78](https://github.com/kcosr/sedes/pull/78))

- Drag individual threads into Groups or onto another thread to create a Group.
  Reference threads in a prompt by dragging them into the composer or choosing
  them with **@**; references survive drafts, stashes, and queued delivery.
  Type after **@** to filter by title, provider, project, or environment, with
  sidebar status indicators, provider icons, keyboard selection, and focus
  retained in the composer. Suggestions keep project and environment labels
  together after the title in wide popups and on a compact second line in
  narrow ones.
  ([#78](https://github.com/kcosr/sedes/pull/78))

- Claude threads support **Compact context** while idle, with retained earlier
  turns, expandable summaries, session statistics, and recovery for uncertain
  outcomes. See [manual compaction](docs/operator/backends/claude.md#manual-compaction).
  ([#76](https://github.com/kcosr/sedes/pull/76))

- A device-local default thread unifies quick navigation and Android voice.
  Choose it in General settings or a thread's context menu; it appears above
  Pinned with activity and unread status, and opens with Ctrl/Command+Shift+H.
  ([#75](https://github.com/kcosr/sedes/pull/75))

- Agents can publish revisioned [HTML previews](docs/user/html-previews.md)
  from files or inline HTML, with local images, optional viewport dimensions,
  fullscreen viewing, and a thread Pages library. Previews load automatically;
  tap to interact in chat while fullscreen and library views accept input
  immediately. An optional [server preview browser](docs/operator/page-previews.md)
  provides screenshots and console output for agents before publishing.
  ([#75](https://github.com/kcosr/sedes/pull/75))

- Codex **Partial** replies appear inline, with a separate notification section
  for Script and Voice delivery, initially off. Partial text can also be selected
  for completion notifications and playback. Work stays active until the turn ends.
  ([#73](https://github.com/kcosr/sedes/pull/73))

- Codex subagent activity shows both model and reasoning inline when either
  differs from the spawning agent, and suppresses them when both match. Both
  use the supplied identifiers without display-name capitalization.
  ([#73](https://github.com/kcosr/sedes/pull/73))

- Projects span locations across execution environments, with rename, move,
  merge, remove, and restore controls. Project Tasks and Workpads are shared
  across those locations. ([#33](https://github.com/kcosr/sedes/pull/33), [#34](https://github.com/kcosr/sedes/pull/34))

- Android native voice supports spoken notifications, headset/background
  recording, reply replay, agent client controls, saved encrypted dictation,
  and **Keep listening** through pauses. Off, Input, and Speak modes separate
  recording from automatic speech; recording destinations and playback filters
  have independent settings. ([#45](https://github.com/kcosr/sedes/pull/45), [#48](https://github.com/kcosr/sedes/pull/48), [#49](https://github.com/kcosr/sedes/pull/49), [#50](https://github.com/kcosr/sedes/pull/50), [#51](https://github.com/kcosr/sedes/pull/51), [#53](https://github.com/kcosr/sedes/pull/53), [#55](https://github.com/kcosr/sedes/pull/55), [#57](https://github.com/kcosr/sedes/pull/57), [#62](https://github.com/kcosr/sedes/pull/62), [#67](https://github.com/kcosr/sedes/pull/67), [#68](https://github.com/kcosr/sedes/pull/68))

- Automations have a searchable overview, dedicated editor, and run history
  with turn outcomes, duration, usage, and **Go to turn**. Uncertain outcomes
  have explicit recovery actions in the UI, API, and CLI.
  ([#58](https://github.com/kcosr/sedes/pull/58), [#59](https://github.com/kcosr/sedes/pull/59))

- Tasks and Workpads offer Thread, Project, Global, and All views with search,
  counts, sorting, and saved preferences. Tasks add backlog, pinning, bulk
  paste, keyboard actions, and prompt attachments. Workpads add editable
  checklists and confirmed permanent deletion. Agents can delete completed
  Tasks when requested. ([#37](https://github.com/kcosr/sedes/pull/37), [#39](https://github.com/kcosr/sedes/pull/39), [#40](https://github.com/kcosr/sedes/pull/40), [#50](https://github.com/kcosr/sedes/pull/50), [#52](https://github.com/kcosr/sedes/pull/52), [#56](https://github.com/kcosr/sedes/pull/56), [#65](https://github.com/kcosr/sedes/pull/65))

- OpenCode v2 2.0.18 runs on Linux locally or through SSH/outbound sidecars,
  with owned or external runtimes, native history, streaming, steering,
  approvals, files, images, skills, and scoped agent tools.
  ([#17](https://github.com/kcosr/sedes/pull/17))

- Codex and Claude support Native Sedes agent tools. Codex, Claude, and Pi
  show expandable viewed-image rows; Claude skill aliases are searchable.
  Live background work appears in the sidebar, while context meters and Pi
  turn throughput remain available without usage accounting.
  ([#10](https://github.com/kcosr/sedes/pull/10), [#11](https://github.com/kcosr/sedes/pull/11), [#14](https://github.com/kcosr/sedes/pull/14), [#16](https://github.com/kcosr/sedes/pull/16), [#20](https://github.com/kcosr/sedes/pull/20), [#24](https://github.com/kcosr/sedes/pull/24), [#29](https://github.com/kcosr/sedes/pull/29))

- Experimental usage accounting records turn and subagent tokens and estimated
  costs, with a Usage explorer, CSV export, and coverage labels. Enable it with
  `SEDES_EXPERIMENTAL_USAGE=1`; the feature defaults off.
  ([#8](https://github.com/kcosr/sedes/pull/8))

### Changed

- Bookmarks now sit in the assistant response footer and jump to the start of
  its text. Response previews include the whole turn, including replies after
  steering or question answers.
  ([#78](https://github.com/kcosr/sedes/pull/78))

- Automatic turn voice notices skip speech and follow-up recording when a newer
  message has been sent in the same thread. See [voice behavior](docs/operator/clients/voice.md).
  ([#77](https://github.com/kcosr/sedes/pull/77))

- Agent-requested listening waits for playback and uses the requested thread
  even with Auto-listen off. Background handoffs preserve the viewed thread and
  draft, and announce their destination when recording-thread announcements are
  enabled. Stop and superseded source replies cancel pending handoffs.
  See [agent voice controls](docs/operator/clients/voice.md#agent-controls).
  ([#77](https://github.com/kcosr/sedes/pull/77))

- Images, Mermaid diagrams, and HTML previews share compact fullscreen
  [zoom controls](docs/user/files-and-context.md#view-images-and-diagrams).
  Images and diagrams support inline pinch zoom and pan, and images use the
  assistant column's width. Chat header options are more compact, and Escape
  exits sidebar search without clearing its filter.
  ([#75](https://github.com/kcosr/sedes/pull/75))

- Voice keeps the last reply target after playback ends, even while another thread
  is open. Idle **Next** returns to the viewed thread; navigating to a different
  thread while idle selects it. See [voice controls](docs/operator/clients/voice.md).
  ([#74](https://github.com/kcosr/sedes/pull/74))

- Codex Speed offers Standard, Fast, and Ultrafast according to the model
  catalog and independent Fast/Ultrafast enablement. Explicit user goal edits
  are recorded with their user origin. The managed TUI keeps its inline
  transcript. ([#27](https://github.com/kcosr/sedes/pull/27), [#44](https://github.com/kcosr/sedes/pull/44), [#73](https://github.com/kcosr/sedes/pull/73))

- Panels occupy remembered Middle, Left, Right, Top, or Bottom regions with
  **Move to**, **Maximize**, and a shared Panels menu. Narrow screens hide
  less-recently-used regions; phones return to Chat when another panel closes.
  Chat includes a pin control, and the sidebar can filter for open Tasks.
  ([#37](https://github.com/kcosr/sedes/pull/37), [#63](https://github.com/kcosr/sedes/pull/63), [#66](https://github.com/kcosr/sedes/pull/66), [#72](https://github.com/kcosr/sedes/pull/72))

- Settings has grouped navigation, deep links, consistent dialogs, and touch
  controls; saved Agents live at `/settings/agents`. Archived threads share
  sidebar scope/search and offer sorting and direct restore. Sidebar search
  uses Ctrl/Command+Shift+F. ([#21](https://github.com/kcosr/sedes/pull/21), [#28](https://github.com/kcosr/sedes/pull/28), [#30](https://github.com/kcosr/sedes/pull/30), [#64](https://github.com/kcosr/sedes/pull/64))

- **Park** replaces Settle in the UI; new input returns parked threads to
  Active. State organization keeps unseen completions under Needs attention.
  Archive/park previews offer to complete affected Tasks and protect against
  stale choices. ([#19](https://github.com/kcosr/sedes/pull/19), [#61](https://github.com/kcosr/sedes/pull/61), [#72](https://github.com/kcosr/sedes/pull/72))

- Codex, Claude, and Pi accept multiple ordered Steers. Stop preserves
  undelivered inputs for explicit restore or dismissal; uncertain delivery
  never resends automatically. Force reset is scoped to its thread and
  unfinished forks and resolves abandoned provider interactions.
  ([#12](https://github.com/kcosr/sedes/pull/12), [#13](https://github.com/kcosr/sedes/pull/13), [#17](https://github.com/kcosr/sedes/pull/17))

- New threads default to Custom settings; accounts support up to 64 backends.
  Android accepts user- and MDM-installed certificate authorities while
  retaining certificate and hostname validation.
  ([#6](https://github.com/kcosr/sedes/pull/6), [#32](https://github.com/kcosr/sedes/pull/32), [#45](https://github.com/kcosr/sedes/pull/45))

- Release maintenance uses concise PR-linked notes, an explicit version policy,
  and automatic changelog/version checks during typecheck and build. Unreleased
  notes summarize the current upgrade instead of superseded protocol steps.
  ([#73](https://github.com/kcosr/sedes/pull/73))

### Fixed

- Android uses patched Capacitor 8.4.3 to block internal HTTP proxy navigation;
  rebuild the Android client after upgrading. See the
  [release verification and advisory dispositions](specs/release-0.2.0.md).
  ([#80](https://github.com/kcosr/sedes/pull/80), [upstream advisory](https://github.com/advisories/GHSA-rvm3-566m-v7fv))

- Windows file and image attachments send without a false reconciliation
  requirement. Supplemental Files roots use Windows path rules for sensitive
  directory checks and labels. Deploy and restart the server; no client or
  sidecar upgrade is required. See [remote attachments](docs/operator/outbound-hosts.md#approve-and-configure).
  ([#79](https://github.com/kcosr/sedes/pull/79))

- Windows Codex sessions preserve the account environment required by configured
  MCP servers, and failed MCP startup appears as a thread warning. Rebuild and
  upgrade Windows sidecars or Managed Local, then restart the affected Codex
  backend. See [Codex setup](docs/operator/backends/codex.md).
  ([#79](https://github.com/kcosr/sedes/pull/79))

- Pi sessions await extension shutdown before disposal, preventing retained
  extension timers from crashing the server during catalogue reads or
  reconnects. Deploy and restart the server; no sidecar upgrade is required.
  ([#78](https://github.com/kcosr/sedes/pull/78))

- Remote Codex, Claude, and OpenCode CLI tool settings retain correct
  availability after sidecar connection and reconnection. Deploy and restart
  the server; this fix does not require a sidecar upgrade.
  ([#78](https://github.com/kcosr/sedes/pull/78))

- Claude reports organization-policy startup failures clearly and recognizes
  subagent replies without attributing them to pending parent-thread input.
  ([#78](https://github.com/kcosr/sedes/pull/78))

- Agents can read and update Workpads up to the existing 262,144-unit text
  limit across Native and CLI surfaces. Size and Unicode errors explain the
  rejected edit without committing it. Rebuild CLI executables and execution
  sidecars together for the updated private tool protocols. See
  [Workpad limits](docs/user/workpads.md#edit-and-save).
  ([#78](https://github.com/kcosr/sedes/pull/78))

- Codex retains verified Sedes creation identity after first-input
  force reset, so recovered sessions keep tool eligibility without replaying
  abandoned input. Tool settings show current backend eligibility separately
  from saved grants, and eligibility updates preserve live transcript streams
  without changing the saved policy revision. Existing affected sessions have an audited
  [offline repair](docs/operator/operations.md#repair-tool-eligibility-after-force-reset).
  ([#78](https://github.com/kcosr/sedes/pull/78))

- HTML previews publish successfully from workspace files even when downloads
  complete immediately. ([#77](https://github.com/kcosr/sedes/pull/77))

- Automation details link consistently to the Automations list and expose
  **Open thread** beside it. Queue/Steer choices open directly above their button.
  ([#74](https://github.com/kcosr/sedes/pull/74))

- Headset Play/Pause finishes transcription and sends speech in Keep listening.
  Any explicit Send with an empty transcript ends without a completion tone and
  continues queued speech; Play/Pause leaves a Send already in progress. Ordinary
  recording Play/Pause and headset Stop discard unsent recordings without leaving
  a recording failure to dismiss.
  ([#74](https://github.com/kcosr/sedes/pull/74))

- Codex live/history parsing, empty-thread recovery, saved security policy,
  settings updates, speed changes, and forks survive reconnects and races.
  ([#18](https://github.com/kcosr/sedes/pull/18), [#26](https://github.com/kcosr/sedes/pull/26), [#27](https://github.com/kcosr/sedes/pull/27), [#38](https://github.com/kcosr/sedes/pull/38), [#44](https://github.com/kcosr/sedes/pull/44), [#70](https://github.com/kcosr/sedes/pull/70))

- Claude history and forks preserve compactions, queued inputs, terminal
  outcomes, and usage without phantom turns or duplicate counts. Lost
  processes leave interrupted turns; Stop and cleanup account for background
  work and child processes. Retained remote output is recovered and reclaimed.
  ([#9](https://github.com/kcosr/sedes/pull/9), [#12](https://github.com/kcosr/sedes/pull/12), [#14](https://github.com/kcosr/sedes/pull/14), [#29](https://github.com/kcosr/sedes/pull/29), [#42](https://github.com/kcosr/sedes/pull/42), [#45](https://github.com/kcosr/sedes/pull/45))

- Archive history loads without resuming an agent; archive progress survives
  navigation. Tool-policy changes, queued-input controls, completion attention,
  and removed-connection handling retain their current state.
  ([#7](https://github.com/kcosr/sedes/pull/7), [#15](https://github.com/kcosr/sedes/pull/15), [#18](https://github.com/kcosr/sedes/pull/18), [#25](https://github.com/kcosr/sedes/pull/25), [#35](https://github.com/kcosr/sedes/pull/35), [#36](https://github.com/kcosr/sedes/pull/36), [#43](https://github.com/kcosr/sedes/pull/43))

- Android voice preserves drafts and recognized text, handles microphone
  reconnection and audio-focus interruptions, and prevents historical replies
  from triggering automatic speech. Opt-in diagnostics trace runtime lifecycle,
  remote event forwarding, and playback without recording message text.
  ([#41](https://github.com/kcosr/sedes/pull/41), [#46](https://github.com/kcosr/sedes/pull/46), [#47](https://github.com/kcosr/sedes/pull/47), [#49](https://github.com/kcosr/sedes/pull/49), [#53](https://github.com/kcosr/sedes/pull/53), [#55](https://github.com/kcosr/sedes/pull/55), [#69](https://github.com/kcosr/sedes/pull/69), [#71](https://github.com/kcosr/sedes/pull/71))

- Automation status reflects running turns, failed runs, and unknown outcomes;
  failed runs reactivate parked threads and force reset ends affected fork runs.
  ([#58](https://github.com/kcosr/sedes/pull/58), [#59](https://github.com/kcosr/sedes/pull/59), [#60](https://github.com/kcosr/sedes/pull/60), [#61](https://github.com/kcosr/sedes/pull/61))

- Task edits protect unsaved changes and keep other rows usable. Mobile
  Add to prompt and settings stay open for further actions; Escape clears
  Tasks/Workpads input before leaving it. Menus, terminal themes, archived
  search, and deep links remain usable across layout changes.
  ([#21](https://github.com/kcosr/sedes/pull/21), [#28](https://github.com/kcosr/sedes/pull/28), [#39](https://github.com/kcosr/sedes/pull/39), [#65](https://github.com/kcosr/sedes/pull/65), [#72](https://github.com/kcosr/sedes/pull/72))

- Windows desktop upgrades handle long temporary paths and refresh shortcuts;
  macOS packages declare local-network access. Linux server/full Electron
  packages retain compatible native dependencies, and Electron Local accepts
  versioned server health responses.
  ([#27](https://github.com/kcosr/sedes/pull/27), [#45](https://github.com/kcosr/sedes/pull/45), [#53](https://github.com/kcosr/sedes/pull/53), [#54](https://github.com/kcosr/sedes/pull/54))

### Removed

- **Remind now**; pin the thread and add a Task instead. Tasks opens alongside
  a thread, including its Global view, rather than from Home or Archived.
  ([#31](https://github.com/kcosr/sedes/pull/31), [#61](https://github.com/kcosr/sedes/pull/61))

- Old panel docking/collapse controls and Shift-click full screen; use
  **Move to**, **Maximize**, and the Panels menu. Workpads' nested-scope and
  archive switches are replaced by its shared views and Archived section.
  ([#63](https://github.com/kcosr/sedes/pull/63), [#65](https://github.com/kcosr/sedes/pull/65), [#66](https://github.com/kcosr/sedes/pull/66))

## [0.1.1] - 2026-09-21

### Breaking Changes

- `install:server` now requires a verified, extracted server package built with
  `package:server`, instead of a built root checkout. Previously installed
  releases must be rebuilt as dedicated packages before activation or rollback.
  Packages use an independent dependency lock, external Node 24.18.0+,
  source-built SQLite/PTY addons, offline activation, and extraction checks.
  Systemd unit creation and updates now require explicit `--systemd` on each
  install or activation; the former `--no-systemd` option is removed. Linux
  and macOS default to installation without service integration.
  ([#4](https://github.com/kcosr/sedes/pull/4))

### Changed

- Add explicit Electron `client` and `full` distribution profiles. Client keeps
  Direct/SSH connections without a bundled backend; full retains Managed Local
  with shared locked server dependencies and target-pruned native payloads.
  Both use separately installed Codex, Claude Code, and Grok executables.
  ([#4](https://github.com/kcosr/sedes/pull/4))

- Redesign Files Changes with a persistent changed-file navigator, automatic
  diff loading, local reading-position restoration, and separate current/history
  review controls. A compact toolbar opens comparison, View, and Review settings
  without shifting the diff; file counts and navigation sit with the files.
  Revision pickers show commit messages and dates, searchable branch groups,
  scoped history, and branch-comparison presets. Requires matching
  clients and managed sidecars with `workspace_files@8`.
  ([#1](https://github.com/kcosr/sedes/pull/1))

- Clarify Linux, macOS, and limited Windows standalone server support, add a
  Windows entry point, and identify Linux as the developer's primary server host.

- Refresh README examples with desktop conversations, bookmarks, inline diffs,
  and mobile thread and terminal screenshots.

- Make test-host discovery portable: Claude native fixtures use PATH or their
  explicit executable override, and sandbox checks use the current home and a
  temporary canary instead of personal configuration files.

- Point repository links and release tooling at `kcosr/sedes`; remove the local
  validation diary and personal test account name. The live Claude conversation
  test now discovers `claude` on PATH unless an explicit executable is supplied.

- Clarify connection diagrams with transport labels, separate client and
  execution SSH hops, and an outbound-host example showing process ownership.
  The README now identifies the developer's primary setup and most-used backends.

- Upgrade the embedded Pi SDK and integration profile to `0.86.0`, including
  the Electron local server. Pi now defaults to cost-aware cache warming
  during active runs and supports per-model compaction budgets in native
  settings. Custom provider extensions must support transcript-based prompts.
  ([#51](https://github.com/kcosr/sedes/pull/51))

### Fixed

- Keep pending messages queued and retry unavailable backends during startup,
  instead of preventing the server from starting.
  ([#4](https://github.com/kcosr/sedes/pull/4))

- Preserve the browser Host header in the development API proxy so same-origin
  mutations pass origin validation.
  ([Issue #2](https://github.com/kcosr/sedes/issues/2), [PR #3](https://github.com/kcosr/sedes/pull/3))

- Bound changed-file filters so long pasted input cannot interrupt saved Files
  navigation.
  ([#1](https://github.com/kcosr/sedes/pull/1))

- Keep historical review comments and reviewed flags off replacement comparisons;
  editing a historical comment no longer creates an unrelated current review.
  ([#1](https://github.com/kcosr/sedes/pull/1))

- Preserve interrupted status when Pi provider setup returns an error after
  cancellation, in both live output and restored history.
  ([#51](https://github.com/kcosr/sedes/pull/51))
- Preserve the global Pi cache-warming setting for remote and isolated
  sessions, including explicit opt-out. Refresh displayed usage for cache
  warming while idle and include known warming requests without creating
  assistant messages. ([#51](https://github.com/kcosr/sedes/pull/51))
- Electron local-server packages retain only the matching Pi native platform
  and architecture and reject foreign native payloads during verification.
  ([#51](https://github.com/kcosr/sedes/pull/51))

Initial release
