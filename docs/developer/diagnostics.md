# Debug diagnostics

Sedes includes opt-in diagnostics for delivery, initial thread loading, seek
behavior, uneven streaming, and expensive client deltas. They are
observational, off by default, and do not change identity, conversation
authority, normalized events, or recovery.

Server logs can contain Sedes thread IDs, RPC methods, lifecycle reasons, and
raw provider error messages. Review and redact them before sharing. The bounded
client diagnostics buffer is content-free by construction, but still includes
browser/device metadata and operational timing.

Use this page after reproducing a problem with normal deterministic tests. For
the broader development workflow see [Development and testing](development.md).

## Attachment failure logs

Ordinary main-server error logs retain failed manual and automatic sidecar
attachment attempts without enabling a debug flag. Look for
`Execution environment <environment-id> attachment (connect)` (or `start`,
`restart`, `upgrade`, or `automatic`). The failure line is followed by bounded
`cause` lines through nested `Error.cause` and `AggregateError` wrappers, so
`sidecar_unavailable` does not hide the underlying handshake or transport error.
These logs preserve the existing failure classification and retry behavior.
Automatic maintenance does not repeatedly log the expected
`sidecar_transport_unavailable` condition while an outbound connector is offline;
Settings continues to show the host as unreachable. Manual attachment attempts
and other automatic attachment failures still log their causes.
Each report is limited to 16 entries with messages capped at 2,048 characters, with control
characters flattened and cyclic causes ignored. Configuration, request bodies,
and arbitrary exception properties are not serialized. Remote errors already
sanitized by the connector or daemon cannot reveal more detail than that peer
sent. Collect both main and connector logs when the reported cause is remote.

For an Antigravity session release failure, the lifecycle report identifies
the release stage and includes any recognized machine codes from the error
chain. The release report omits raw exception text and native session details.
When the command and local cleanup both fail, check both causes in the
lifecycle report. A later applied host receipt settles the remote action
independently of local cleanup.

## Native archive synchronization

Ordinary main-server logs include `[native-archive]` records for supported native
archive/restore attempts. They contain the Sedes thread ID, action, resulting
state (`active`, `archived`, `missing`, `busy`, or `disabled`), and `changed`.
Unsupported backends emit no record. Failures use the normal bounded background
error reporter with `Native archive synchronization for thread <id>`.
The structured outcome records contain no transcript, native path, credential,
or host address; failure logs follow the ordinary error-redaction guidance above.

A refusal before the inventory commit emits `archive_preparation_refused` in
the main server’s opt-in delivery diagnostics. It records the Sedes thread ID,
the stage that refused the archive, and bounded error classes and codes when
an exception was raised. This distinguishes a failed provider check from a
provider reporting that it could not establish a result.

When archive preparation exceeds its deadline, the same diagnostics emit
`archive_preparation_timed_out` once. `stage` identifies the current operation,
`stageDurationMs` measures time spent on it, and `durationMs` measures total
archive time. `applicationThreadId` identifies the current family member or
the requested thread during inventory validation. A bulk-wide check can omit it.
For remote Claude, look for `acquire_connection`, `await_connection_close`,
or `reconnect` for a connection wait, `provider_check` for inspection,
and `apply_output` or `acknowledge_output` for retained output.

A successful Sedes archive response confirms its local inventory commit; native
failure does not undo it. Use the corresponding outcome or failure record when
checking a manual sweep. Unknown native outcomes retain an existing recovery
guard across restarts: inspect the provider and use Force reset before another
native mutation. Repeated requests leave the guard intact.

## Server delivery diagnostics

SSE frame and pending-byte diagnostics count decoded UTF-8 event bytes. They do
not measure compressed HTTP transfer size. Thread and application streams may
use negotiated gzip; inspect HTTP response headers and wire measurements when
comparing network traffic.

Set `SEDES_DEBUG_DELIVERY` to any nonempty value before starting Sedes:

```sh
SEDES_DEBUG_DELIVERY=1 \
SEDES_CONFIG_FILE="$PWD/config/server.example.json" npm start
```

Remove the variable and restart when the investigation is done. The markers
are:

- `[delivery]` — mutation admission, runtime acquisition, enqueue/dispatch,
  and lightweight publication;
- `[delivery-dispatch]` — queue dispatch, retry-anchor capture, submit,
  completion replay, and totals;
- `[delivery-voice]` — completion provenance, notification admission and
  suppression, subscriber counts, listener delivery, and application-stream
  closure; see [Voice delivery](#voice-delivery);
- `[delivery-capture]` — cache-only application state merged with the current
  normalized generation;
- `[delivery-thread-load]` — correlated bound-thread runtime acquisition start,
  success, and failure with request ID, Sedes thread ID, and duration;
- `[delivery-thread-handshake]` — when the client also requests thread-load
  diagnostics, one content-free record with the server-generated request UUID and
  pre-header route/runtime/total timings for every successful stream attempt,
  including caught-up resumes with no snapshot or replayed events;
- `[delivery-stream]` — thread SSE stream lifecycle: open with handshake
  class, duration, and snapshot frame bytes; pending-buffer overflow and
  write-drain waits with bounded pending event/byte counts; and close with a
  bounded reason (`drain_timeout`, `initial_drain_timeout`, `drain_overflow`,
  `frame_byte_limit_exceeded`, `stream_error`, `overflow`, `client_closed`,
  `load_error`, or `unexpected_error`) plus live state and pending counts;
- `[delivery-rpc]` — Codex RPC method, duration, and outcome;
- `[delivery-attachment]` event `antigravity_thread_observation` — the first
  failure in a thread observation gap, recovery after a successful refresh, or
  a closed provider handle. Includes the Sedes thread, backend, environment,
  failure stage, and sanitized error classes and codes;
- `[delivery-attachment]` events `codex_speed_eligibility` and
  `codex_speed_presentation` — Speed eligibility and visible availability
  transitions; see [Codex Speed availability](#codex-speed-availability);
- `[delivery-attachment]` event `claude_runtime_command_failed` — failed
  main-side Claude persistent-runtime commands, with backend/environment IDs,
  command name, attachment versus execution stage, elapsed time, and sanitized
  error classes/codes. Requests, native session IDs, and provider content are
  excluded. The corresponding remote event `claude_sidecar_command_failed`
  records the error before the sidecar protocol sanitizes it; enable the
  persistent-sidecar capture below to collect it. Claude read failures retain
  their cause for the existing bounded
  thread-load diagnostics without changing the browser error;
- `[delivery-attachment]` event `codex_backend_observer_failed` — bounded
  Codex observer errors, including subagent discovery and root admission
  failures; contains backend identity and sanitized error classes/codes only;
- `[delivery-lifecycle]` — Codex client-generation transitions and bounded
  machine closure classifications for an unexpectedly closed shared
  generation; and
- `[delivery-attachment]` — content-free JSON records for main-side persistent
  Codex attachment/recovery stages, receipt processing and acknowledgment
  failures, and sidecar session/byte-stream closure. Correlation fields include
  environment/backend IDs, generation/controller epoch, and local attachment
  IDs where available; attachment IDs are not authentication nonces. Errors
  retain only bounded recognized classes and machine codes, never stacks,
  arbitrary messages, payloads, or credentials. Claude lifecycle records alone
  admit UUID-validated native session IDs for correlation with saved bindings. Sidecar
  records distinguish a requested close from a byte-stream exit (including
  process exit code/signal when the carrier provides them), frame/protocol
  closure, and heartbeat failure. Heartbeat failures and slow successful
  heartbeats include duration, pending operation counts, and time since inbound
  and outbound activity. Runtime event failures distinguish body decoding,
  schema validation, and listener processing before requesting carrier closure.
  Command failures and stages taking at least one second distinguish body
  encoding, the RPC wait, and response-body decoding. The RPC wait includes
  remote work and response transfer; it is not a native-provider-only timing.
  Successful receipt/acknowledgment timing records are emitted only for stages
  taking at least one second. Logging failures cannot change recovery behavior;
- `[delivery-event-loop]` — a startup confirmation and process-local lag samples
  from main or the persistent sidecar daemon. An unreferenced one-second timer
  samples a 20 ms event-loop histogram and reports only when maximum delay or
  timer drift reaches 100 ms. Samples contain PID, role, timestamp, sample
  interval, maximum/mean delay, interval user/system CPU milliseconds, RSS bytes,
  and the bounded file sink's dropped-record count. CPU is for the whole process,
  not a particular provider; no stacks or application content are collected;
- `[delivery-grok]` — content-free Grok provider-update ingestion, history
  publication, prompt-correlation and tool-projection dispositions,
  prompt-failure classification, resnapshot requests, normalized snapshot
  rebuilds, and handle event sequencing.

Remote Codex and Claude `*_runtime_host_event_failed` attachment markers identify
the first event admission, body encoding, or send failure before detaching the
shared carrier. They include bounded machine error codes, event byte size,
queued event count/bytes, and controller epoch; they never include event bodies.
Main's `sidecar_byte_stream_closed` preserves SSH exit code, signal, and a
redacted `diagnosticCode`. A `sidecar_zstd_frame` receive record reports the
validation stage and encoded and decoded lengths. At the checksum boundary,
`checksumTrailerBytes` gives the bytes remaining after the final block. The
required checksum occupies four bytes. Senders validate compressed output
before writing it, use the plain encoding when the compressor returns an
invalid frame, and log up to eight such rejections per carrier. On carrier
closure, each sender logs at most its last 128 attempted compressed writes with the local
operation or event label when available. Correlate opposite roles using
execution environment, carrier generation, compressed-frame ordinal, and
time (controller epoch and main attachment ID further scope each endpoint).
Ordinals count only compressed frames, starting at one for each direction
of a carrier. A rejected compressed frame cannot supply its own operation
label. A streamed body exposes its sidecar capability and frame kind. Antigravity
request and reply body records use the validated command action as their label.
These markers require the corresponding main and sidecar builds and the
existing delivery diagnostics opt-ins. No frame bytes, session nonces, or
provider payloads are recorded.

Current sites are `thread-mutation-gateway.ts`,
`queued-input-dispatcher.ts`, `thread-runtime-coordinator.ts`,
`thread-sse.ts`,
`codex-client-facade.ts`, `codex-daemon-supervisor.ts`, `codex-speed-session.ts`,
and `codex-thread-presentation-provider.ts`, plus the bound-thread event route in
`normalized-app.ts`. Grok-specific sites are `grok-session-lifecycle.ts` and
`grok-conversation-driver.ts`. A failed `[delivery-thread-load]` record contains only
bounded error class, normalized backend category/code, and machine-like
internal codes. It never records exception messages, provider content, paths,
or native thread identifiers. There is no `SEDES_DEBUG_PROJECTION` flag in
this source tree.

### Codex Speed availability

With `SEDES_DEBUG_DELIVERY` enabled on main, `codex_speed_eligibility` records
the first observed state and subsequent changes for each Sedes thread handle.
It uses the same eligibility checks as active Speed admission. The record
includes Sedes thread/turn IDs, backend ID, an ephemeral `handleId`, activation
ID, shared-client generation, activation/native-control generations, and a
bounded reason such as `no_activation`, `native_turn_changed`,
`step_switching_disabled`, `desired_model_changed`, `managed_tui`, or
`uncertain_connection_changed`. Native control is represented by its derived
Sedes turn ID, never a native session or turn identifier. Boolean checks retain
policy, model-match and ownership evidence without logging model names,
configuration, prompts, or provider payloads.

`activationLoss` distinguishes a new handle from invalidation, rerouting,
completion, native idle, or connection change. A `closed` record and a new
`handleId` at the same generation show a Sedes handle replacement even when the
shared Codex runtime did not reconnect. `no_activation` does not by itself
establish why a handle was replaced. A `native_idle` record means there is no
current run to update; it is not an unavailable reason for saved Speed.

`codex_speed_presentation` records the actual `available`, `read_only`, or
`hidden` projection and distinguishes missing controllers, unavailable policy,
missing offered tiers, and current-run restrictions. Correlate its thread and
handle IDs with eligibility records and existing RPC/lifecycle logs. Repeated
unchanged reads emit nothing. Each handle retains one diagnostic fingerprint;
presentation deduplication is scoped by principal/thread and capped at 4,096
entries, so an evicted thread may emit its current state again. Both events use
the existing bounded diagnostic file sink when configured; logging failures do
not affect Speed or recovery. Only a main-server update is needed for these
records, including sessions on remote sidecars.

For a disabled Speed incident, record the Sedes thread ID and UTC time, then
collect main's journal (or optional diagnostic file) covering the preceding
available state, the first unavailable transition, and recovery. These events
require no click on the disabled control and no active Speed mutation. Do not
replay an uncertain mutation just to create diagnostic evidence.

### Persistent-sidecar capture and bounded files

Main enables these diagnostics through `SEDES_DEBUG_DELIVERY`. Its normal stderr
output is retained by systemd when installed as a service. An optional
`SEDES_DEBUG_DELIVERY_FILE` also copies the content-free `[delivery-attachment]`
and `[delivery-event-loop]` records to a private file; it does not intercept
ordinary logs or copy provider exception messages. Use an absolute file path
under an existing directory owned by the current account with mode `0700`.
The literal `{pid}` in this operator-selected path expands to the current PID;
use it when child processes might inherit the same environment. A file path must
have only one writer.

Persistent SSH/outbound sidecar daemons use a separate, remote operator opt-in
because their launch environment is sanitized and stderr may be `/dev/null`.
In the exact service directory on the remote host:

```text
~/.local/state/sedes/sidecar/services/<service-key>/diagnostics.json
```

create an account-owned, non-symlink file with mode `0600` containing exactly:

```json
{"delivery":true}
```

The service directory must remain private (`0700`). The next daemon startup
reads this file and creates a private `diagnostics/` directory, then writes to
`diagnostics/delivery-<pid>.jsonl`. Configuration is not read dynamically. Use
the supported daemon restart procedure when retained work permits it; replacing
an SSH carrier alone does not restart the persistent daemon. Remove the opt-in
file and restart the daemon to disable capture. Do not edit `service.json`,
reset retained work, or replay an uncertain operation to enable diagnostics.
Absent, malformed, oversized, or insecure opt-in files leave diagnostics off.
The remote opt-in and file capture currently support Linux and macOS; Windows
does not enable this POSIX file path. Main's stderr lag monitor remains portable.

Each file is mode `0600`, capped at 1 MiB, with one replacement `.1` rotation.
Existing insecure files, symlinks, hard links, and non-private parent directories
are refused. The asynchronous pending-write buffer is capped at 64 KiB and each
record at 8 KiB; overload drops diagnostic records instead of delaying provider
work. Graceful shutdown allows up to 500 ms to flush optional logging. Each PID
has its own bounded files. A persistent sidecar daemon starting with the opt-in
keeps its own capture and those of the four most recent earlier capture PIDs
(daemons or workers), and deletes older captures of PIDs that are no longer running; collect an incident's
files before several restarts. Main's operator-selected
`SEDES_DEBUG_DELIVERY_FILE` captures are never deleted; remove old PID files
there after collecting the incident. File-output failure does not affect
application startup or recovery.

### Native Pi lifecycle and recovery capture

Native Pi uses the same `[delivery-attachment]` gate on main and the execution
host. Update both server and persistent sidecar to collect the complete chain;
no client update is required for this diagnostic surface. Remote process records
need the persistent-sidecar opt-in above **before daemon startup**. Main's flag
alone does not enable remote capture.

For a slow warm Send, compare two consecutive messages on the same attached
thread. Correlate the delivery-dispatch timings for retry-anchor capture and
submission with the launch records below. A new `attachmentId` on a session
launch identifies a new Pi process. On the same session, compare client Streaming
diagnostics for the first item arrival with the browser batch and commit times.
The submit duration includes receipt verification and can include a fresh
history projection. Browser arrival and paint have separate clocks.

Correlate main's `applicationThreadId`, `handleId`, and `handleGeneration` with
the execution host's matching handle, `runtimeId`, and per-launch `attachmentId`:

- `pi_native_launch_started/ready/failed` and `pi_native_process_exited` record
  launch results and the actual child exit code/signal, even when a preceding
  protocol failure initiated cleanup.
- `pi_rpc_protocol_failed` and `pi_companion_protocol_failed` distinguish
  decoding/validation, response correlation, authentication, and listener
  failures. `pi_rpc_closed`, `pi_rpc_transport_closed`, and
  `pi_companion_closed` retain bounded closure reasons. `requestedClose` means
  the close API was called, including cascading cleanup after another failure;
  use the first failure in the chain to identify the trigger.
- `pi_native_read_failed/recovered` record observer and control-read failure
  transitions. Repeated identical polling failures are suppressed until the
  safe error signature changes or a read succeeds. A recovered read does not
  prove that a session is writable or its process has recovered.
- `pi_native_failure_observed`, `pi_native_replacement_requested`,
  `pi_native_recovery_started`, `pi_native_residency_release`, and
  `pi_native_attach_started/ready/failed` trace retained failures, replacement,
  draining/retirement, and reattachment. Failed release/cleanup records keep
  their bounded machine error codes.

No native session path, command, environment, prompt, payload, stderr, exception
message, or stack is captured. These records add no retries or provider calls;
unchanged successful polling emits no record. Collect both main's journal and
the remote daemon's bounded files promptly after an incident. A connected host
or backend alone does not prove that an individual Pi child is still alive.

### Claude worker lifecycle capture

The existing main/sidecar delivery opt-in also reaches installation-owned
workers. Claude's supervisor and inner worker create separate bounded
`delivery-<pid>.jsonl` files beside the owner's diagnostic file (when a file
sink is configured). They never share the owner's writer. Worker-internal
records are file-only so they cannot exhaust the managed worker's stderr byte
limit; without a configured file sink, only the parent-side records are captured. The remote sidecar
opt-in must be enabled before launching the worker; already-running workers
do not acquire new settings. Old-worker files use the same PID retention rules
above. No additional flag, wire event, or database state is introduced.

Look for `managed_worker_process_started`, `managed_worker_close_requested`,
and `managed_worker_process_closed` to correlate backend/environment, carrier
generation, actual worker PID, parent PID, exit code, and signal. These
provider-neutral process records apply to every installation-owned worker;
provider session interpretation remains backend-private.

Claude adds `claude_worker_probe_started/completed/failed`,
`claude_worker_generation_started/ended`, `claude_worker_retire_requested`,
`claude_worker_fence_requested`, and `claude_worker_client_closed`. Individual
failures emit `claude_worker_query_failed`, `claude_worker_session_failed`,
and `claude_retained_session_failed` **before** generic failure normalization.
Their `nativeSessionId` accepts only a UUID; correlate it with the saved Claude
conversation binding. These records include only bounded error classes and
machine codes, never raw provider messages, stacks, stderr, tool arguments,
configuration, prompt contents, or credentials.

`claude_worker_lifecycle` records from the supervisor/inner worker include
stages `started`, `signal`, `carrier_closed`, `go_away`, `cleanup_failed`,
`supervisor_failed`, `parent_ipc_failed`, `inner_exited`, `failed`, and `ended`. Follow the PID and
generation chain to distinguish main detachment from a native query failure,
worker cleanup failure, explicit fence, or process exit. A failed probe alone
does not prove it caused the worker failure. Shutdown flush is bounded to
500 ms; abrupt termination or a full diagnostic buffer can still lose records.

The change is observational. It does not change detach, interrupt, cleanup,
retirement, retry, or recovery behavior. Other backends retain their existing
provider-specific diagnostics; only Claude consumes the new worker lifecycle
capture settings.

### Bounded main CPU capture

If lag samples identify main as the stalled process, an operator can capture one
CPU profile at the next main startup without opening a debug TCP listener:

```sh
install -d -m 0700 "$HOME/.local/state/sedes/cpu-profiles"
SEDES_DEBUG_DELIVERY=1 \
SEDES_DEBUG_CPU_PROFILE_DIRECTORY="$HOME/.local/state/sedes/cpu-profiles" \
SEDES_DEBUG_CPU_PROFILE_SECONDS=90 \
SEDES_CONFIG_FILE="$PWD/config/server.example.json" npm start
```

Both `SEDES_DEBUG_DELIVERY` and the profile-directory variable are required. The
directory must already exist, be an account-owned non-symlink directory, and
have private permissions. The requested window defaults to 90 seconds and must
be an integer from 1 through 120; invalid settings disable this capture. The
main-only implementation uses an in-process `node:inspector` session at a 10 ms
sampling interval. It does not open an inspector listener, evaluate JavaScript,
or collect a heap or request bodies. Neither its capture timer nor the session
keeps an otherwise idle process alive.

The deadline requests a stop on main's event loop; a stall that prevents that
callback from running can extend the actual capture duration. The completion
record reports the measured duration. Graceful main shutdown also stops the
profile and disconnects the session. Shutdown waits at most 500 ms for optional
capture cleanup; on timeout it disconnects inspector and cancels any delayed
capture startup or pending profile write. Startup, completion, and failure records
use `[delivery-cpu-profile]` on stderr with only normalized codes, PID, timing,
and byte counts; they do not contain profile contents, paths, or raw errors.
Failures do not prevent startup or make application shutdown fail.

Completed profiles are written to
`main-<pid>-<timestamp>.cpuprofile` in the chosen directory, with mode `0600`,
exclusive creation, and no symlink/hard-link reuse. Output above 8 MiB is
discarded. Unlike the content-free timing records, a CPU profile includes
sampled function names and source locations, including local paths. Keep the
artifact private and inspect those fields before sharing it. This POSIX capture
supports Linux/macOS main processes only; it is not included in the sidecar
artifact. Remove the profile opt-in from the service environment after capture
so subsequent restarts do not generate additional files. Existing captures are
preserved rather than automatically deleted.

## Bounded client buffer

Thread loading distinguishes `current_checkpoint` and `overflow_checkpoint`
from small retained replays. A checkpoint sends the current in-memory thread
at a captured event watermark; it does not reload provider history or reset
other viewers. Snapshot timing/byte fields also describe these checkpoint
frames. For a resumed connection, the existing `snapshot_fallback` replay
outcome means a checkpoint replaced the suffix, either because the cursor was
unavailable or because projected checkpoint bytes were cheaper.

Reproduce cumulative-output replay costs without a provider:

```sh
env -u NODE_ENV node --import tsx scripts/performance/thread-catchup.ts
```

This benchmark compares actual SSE bytes and five-trial encode/apply medians
for 640 cumulative updates to one message against a current checkpoint, checking exact final
state and retained older history. Its timings exclude publication, network,
the SSE byte parser, and rendering; use live diagnostics for those costs.

Settings → Diagnostics exposes independent **Thread loading diagnostics**, **Seek
diagnostics**, **Streaming diagnostics**, and **Composer input diagnostics**
toggles. Enable only the relevant category, clear the buffer, reproduce once, and choose **Copy log**. The
browser-local buffer holds at most 1,200 entries and is useful in the packaged
Android client where developer tools are inconvenient.

### Android startup and resume

For a slow return, enable **Startup and resume diagnostics** before leaving
Sedes. **Clear copy buffer**, background the app, and return to it. After a
slow return, use **Copy log**. Compare that return with a fast one. No server
flag, voice connection, or attached debugger is needed.

Android owns this opt-in (off by default) and the last 20 attempts in private
app preferences. It applies to the installation across connection switches.
The recorder timestamps callbacks before queuing storage work off the UI
thread. Writes are batched for 100 ms, so an abrupt process exit can lose the
last observations. Stopping keeps the history. Clearing invalidates the current
attempt without disabling recording. Copy includes the `androidStartup` object
even when stopped, or an unavailable status on bridge or validation failure.
Only fixed event labels, timings, counts and availability flags enter these records.

Each entry starts at `wallTimeMilliseconds` (Unix time). `kind` identifies
`create` (no saved instance state), `recreate` (saved state supplied),
`restart` (return after stop), or `resume` (return after pause alone).
Use `processAgeMilliseconds` to distinguish a recently started process from
a long-lived one. A recreated activity can occur in either. For a retained
activity, `sincePauseMilliseconds` measures time away separately.

`milestonesMilliseconds` gives the first observation of each event relative
to entry into the starting activity callback, using Android elapsed realtime.
Missing milestones can be expected, especially when reusing a loaded WebView.

- `bridgeStart` follows layout inflation. `bridgeReady` follows Capacitor setup.
  `activityStarted`, `resumeStart`, `resumeEnd`, and `windowFocus` track the
  native lifecycle. `frameSubmitted` is the first hardware frame commit callback
  registered at resume. That frame can still be empty.
- `pageStarted`, `pageCommitVisible`, and `pageLoaded` track main document
  navigation. Page commit can precede visible app content. `rendererGone`
  records renderer loss when observable.
- On a retained activity, `probeSent` precedes Capacitor's app state
  notification. `probeReturned` is the direct WebView evaluation callback on
  Android's UI thread, bypassing the plugin queue. `resumeVisualReady` is a
  separate visual-state callback requested immediately at resume.
  `foregroundSent` marks the later diagnostics plugin notification.
- `webBootstrap` and `reactCommit` mark bridge receipt at client startup and
  after React's initial commit. On return, `webResumed` marks receipt of the
  foreground round trip. `webVisible` follows an observed visible document,
  `webFrames` follows two animation frames, and `visualReady` is WebView's
  callback that the submitted DOM is ready for the next draw. These timings
  include bridge scheduling. They do not prove pixels reached the display.

For a retained activity, inspect `webWork.events` in order of start time. The
direct probe samples wall time once to align `startMilliseconds` with native
activity entry. That alignment is approximate and can shift if the system clock
changes. Durations use the browser's monotonic clock. A missing duration on an
operation means it was still pending at capture. Markers have no duration.

- Compare `probeSent`, the browser's `probe`, and `probeReturned`. A late
  `probe` means JavaScript ran late, which can include work already queued.
  A prompt `probe` with a late `foreground` or `webResumed` points toward
  notification handling or the bridge. `nextTask` and `firstFrame` are a
  zero-delay timer and animation callback scheduled directly by the probe.
  The plugin path records `foreground`, `visible`, `frameOne` and `frameTwo`.
- `appActive`, `appVisible` and `appOnline` identify resume triggers.
  `reconnectStreams` measures synchronous work and counts reopened streams.
  `sessionRefresh`, `voiceRefresh` and `voiceConnect` include async waits.
  Compare these with synchronous `sessionInstall`, `voiceUpdate`,
  `applicationEvent`, `threadEvent` and `threadCheckpoint` processing.
- `appRenderToCommit` and `threadRenderToCommit` span render entry through the
  layout effect of the connected app and thread components. They can overlap
  and include descendant rendering and scheduling. They measure elapsed time.
- When supported, `longTask` and `longFrame` describe long browser tasks and
  animation frames. `styleAndLayout` spans the frame tail from style and layout
  start. Overlapping durations must not be added. The recorder discards page
  URLs, script names and attribution. See `longTasksSupported` and
  `longFramesSupported` to distinguish unsupported observations from an idle trace.

The client batches up to 48 events (six of each kind, with `truncated` on
overflow). It sends the report 1.5 seconds after the second visible frame or
after 12 seconds from the probe, whichever timer fires first. Copy and stop
also flush pending work. A rapid switch away or a blocked renderer can leave
only native milestones. Compare with **Thread loading diagnostics** if
needed. For delays before activity entry or unexplained scheduling gaps,
capture an Android system trace.

### Voice delivery

On Android, **Voice diagnostics** adds an independent native capture to the
same **Copy log** and **Clear** controls. Its device-local setting is off by
default and survives application restart; captured records do not. The native
ring holds at most 512 records, including while the WebView is backgrounded.
It records notification receipt, queue admission and drops, stream/policy
generations, synthesis start, playback start and drain, interruption, and
interaction completion. Playback start means Android's playback head advanced;
drain means the submitted frames finished playing. Neither means a person heard
the audio. Synthesis completion alone does not prove playback completed.

Records contain counters, bounded reasons, timestamps, and validated hashed
source event IDs. They exclude message text, titles, thread IDs, audio, request
bodies, provider errors, and credentials. Disabling capture stops new records;
**Clear** removes retained records. Copy remains available while disconnected.

On the server, `SEDES_DEBUG_DELIVERY` enables stderr-only `[delivery-voice]`
records. These include normalized thread/turn IDs, `live` or `recovered`
completion provenance, shared event claims, voice suppression reasons, and
listener-delivery counts. They are excluded from the optional delivery file
sink. Subscriber counts describe application streams (browser, Electron, or
native), not online phones. A successful listener call proves only that the
server handed the frame to that stream's queue. Application-stream closure
records include a bounded reason, lifetime, and pending inventory/transient
counts and bytes before cleanup.

When an opted-in reservation is eligible, `early_reply_captured` identifies
its live source by hashed event ID. `early_reply_first_segment` gives the
number of recipients and elapsed milliseconds since capture.
`early_reply_stopped` records the bounded reason and elapsed time. Compare
these events with the same ID's terminal publication and the device playback
records to distinguish source timing, speech synthesis, and output timing.

To investigate missing speech, match the server's hashed `sourceEventId` to the
native record: `recovered` suppression is expected during state reconciliation;
`no_recipients` means no eligible application stream at dispatch. A published
frame without native receipt narrows the gap to stream delivery. Native receipt
followed by a drop explains admission; synthesis without playback drain points
to speech or audio interruption. Capture on both ends before reproducing:
bounded logs cannot establish an exact history of offline notifications and do
not add acknowledgments, retries, or catch-up delivery.

### Android headset taps

Use an updated Android client. Before starting playback, turn on **Settings →
Diagnostics → Voice diagnostics** and choose **Clear copy buffer**. Keep
**Headset controls** on and **Auto-listen** off. In ordinary Speak mode, queue
two replies and tap once during the first. Note the tap time and which reply
plays afterward. Repeat with the same headset and mic, changing only
**Interrupt spoken replies**. Choose **Copy log** promptly, then disable diagnostics.
Leave **Voice input capture** off. No server flag or microphone recording export
is needed.

Compare `nativeVoice.entries` in sequence order using `elapsedMilliseconds`.

- `media_session` shows whether Sedes advertised an active session and playing
  or paused state. `playback_controls` captures the settings at speech start.
  Check `voice_monitor` for `armed` to confirm the mic was actually monitoring.
  An `unavailable` reason of `cooldown` means a recent routing failure delayed
  another attempt. Wait 30 seconds and try again.
- `media_button` shows the key category, action, repeat flag and dispatch path.
  A first down for hook, play/pause, play or pause goes directly to Sedes.
  Other keys, repeats and releases pass to Android's default handler.
  `media_transport` records Play, Pause, Next or Stop callbacks, which can
  also arrive independently. A key and a callback can represent one tap.
- `headset_action` gives the result, including `skip`, `record_reply`, or a
  reason such as `stale_interaction`. Synchronous effects such as a
  `playback_stopped` entry with reason `skipped` can precede the result.
  Check which reply plays next. If neither callback appears while the session
  is active, the log cannot establish where Android or the headset handled the tap.
- `audio_route` samples the routed output category, Android mode and track
  usage at playback start and on routing changes. A split route keeps media
  playback with a separate mic. Device names and addresses are excluded.
  Look for `audio_focus` moving from `paused` or `ducked` to `normal`, or
  `voice_monitor` moving from `lower` to `restore` without `confirm`. Either
  can briefly interrupt the sound while the same item continues.
- If the monitor becomes `disarmed` mid-reply, check its reason. A change
  from `communication` to `media` usage on the same reply indicates Sedes
  rebuilt the playback track after losing the monitored route.

### Android voice input capture

In an Android debug build, enable **Settings → Diagnostics → Voice input capture**.
Reproduce the cutoff, then record a second sample with **Keep listening** and
finish it manually. Ordinary delivery still applies, including automatic sends.
Wait for recognition to finish. Choose **Export voice diagnostics**, pick a
destination such as Downloads and wait for the saved confirmation. The ZIP
includes private audio and transcript text. Share it only with intended recipients.
**Clear recordings** disables capture and removes the in-memory recordings.
Files you already exported remain at the selected destination.

This independent opt-in starts off and applies to new Android dictations,
including auto-listen. It excludes Realtime calls. The process keeps the
latest ten recordings in memory and up to the last 90 seconds of audio per
recording. Turning the switch off freezes the current records. A native account
disconnect, including a temporary authentication failure, or an app process
exit clears the recordings and turns capture off. Check the switch after
reconnecting and re-enable capture before reproducing the issue. **Copy log**
never includes these recordings. No Sedes server setting or storage permission
is required.

Each folder in the ZIP represents one recording, oldest first.

- `input.wav` contains the original 24 kHz mono PCM16 input used by the detector.
- `timeline.json` includes the effective timeouts, `dictationEnvironment`, speech thresholds, initial Keep listening state,
  stop reason, mode changes, segment boundaries, transcription commitments,
  acknowledgments and returned text. Times are milliseconds since arming the
  microphone. An unset stop reason means the snapshot preceded the stop.
- `decisions.csv` records the actual 100 ms detector decisions, including the
  last speech sample and elapsed quiet time. Compare each frame's normalized
  `rms` with its `thresholdRms`. The threshold starts at 0.012 and drops to
  0.004 (Quiet), 0.005 (Everyday) or 0.008 (Loud) once speech starts. A held frame suspends automatic
  endpoints. A quiet time of -1 means speech has not started.
- `levels.csv` contains normalized RMS and peak measurements in 20 ms windows
  computed during export. Several rows can share a microphone callback time.

Use absolute sample positions for audio timing. Subtract `audioStartSample`
from a sample position and divide by 24,000 to seek within the WAV. End
positions are exclusive. Compare elapsed times against sample times to
distinguish a delivery delay from a detection decision. The last 512 events
and up to 131,072 transcript characters per recording are retained. The
timeline flags event or text truncation.

### Voice send and composer handoff

The same **Voice diagnostics** toggle also records voice submission. Rebuild
the Android client to include both its bundled browser and native changes.
Enable the toggle, choose **Clear copy buffer**, return to the thread, reproduce
one send, then return to Diagnostics and choose **Copy log**. No server restart
or server diagnostic flag is needed. Disable the toggle after collecting the log.

The browser's `voice` entries include:

- `composer_state` and `task_staged`: whether the retained composer is active,
  Chat is visible, the view is live, and voice submission is available, plus
  task/attachment/upload counts. `composerInstance` is a client-local counter
  identifying the mounted composer, not a thread ID. `composer_state.targetActive`
  identifies the current thread in Chat mode independently of panel visibility:
  opening Tasks or Files can make `active` and `chatVisible` false while
  `targetActive` and `composerAvailable` stay true.
- `foreground_context_requested` / `foreground_context_applied`: availability
  sent through the Android bridge and the native reply. A request does not
  establish when Android applied it. Failures have their own marker.
- `handoff_route_selected`: `live` captures the mounted composer; `saved` reads
  the original thread's draft after the departure flush.
- `draft_captured`, `draft_save_*`, `saved_draft_*`, `departure_flush_*`, and
  `delivery_*`: captured counts, saves, and delivery outcomes. Save completion
  is distinct from delivery completion. `submission_settled` only means the
  client attempt settled; inspect `delivery_finished`, `delivery_failed`, or
  `submission_failed` for its result. A save failure also prevents delivery
  from starting. Delivery completion reports server acceptance/queueing, not
  completion of the provider's response.

The native buffer records `foreground_context`, `recording_route_selected`,
handoff offer/claim/accept/decline, and `native_submission_started`. The route
entry is recorded at capture end, with native/app visibility, composer
availability, whether the recording targets the foreground thread, and
`composerSelected`. False means native selected speech-only submission; the
saved composer draft is not part of that path. True means a composer handoff
was selected, even if the user navigates before recognition completes.

Both buffers use the random recording UUID as `recordingId` for correlation.
They never include thread/task IDs, task titles, draft text, attachments' names,
audio, credentials, or raw errors. Browser and native elapsed clocks have
different origins; compare ordering within each buffer and correlate recording
IDs rather than subtracting their elapsed timestamps.

For a missing task, compare a send from Chat with one from the mobile Tasks
panel. Check `task_staged` and `composer_state`, then the native route decision.
If a composer was selected, follow its captured task count through save and
delivery. To distinguish timing from panel state, repeat each case immediately
after staging and after allowing the draft save to finish. Capture must be
enabled beforehand; these bounded logs cannot reconstruct a previous failure.

### Composer input

Composer input diagnostics records native focus/blur, beforeinput/input and
composition events, send pointer-down/click, draft capture, synchronous clear,
and refocus requests. Entries contain event timing, state/DOM text lengths,
textarea focus status, input type, composing status, and the effective refocus
setting at capture. They never copy input/composition data or message text.
This category uses only the bounded copy buffer, without Android console output.

Enable it in Settings → Diagnostics, clear the buffer, dictate a message, and tap
Send with your usual refocus setting. Copy the log promptly after text
reappears; a successful send is also useful as a comparison. Compare blur/focus
ordering and native input events against `send_captured`, `send_cleared`, and
`send_refocus`. A refocus entry records a request, not proof of a focus change.
The trace itself observes events without changing submission.
After a Chat Send/Steer/Queue, the composer discards composition updates for
250 ms, restoring the accepted draft immediately without blurring. Ordinary
non-composing input and paste remain accepted. `composition_update_discarded`
records each discarded update before restoration. Starting fresh dictation
within that window can also have its initial updates discarded. There is no
delayed clear; updates after the deadline are accepted normally.
Disable the category after collecting evidence.

### Thread loading

Run the turn-summary browser measurement against a current build with
`env -u NODE_ENV npm run measure:browser -- --prebuilt tests/performance/turn-summaries.spec.ts`.
It records the first thread SSE frame and the first correct displayed reply separately,
along with body request counts and response bytes for cold and retained-store opens.
Full view needs zero historical summary reads. Ten simultaneously visible available
turns in cold Summary view fit in one body batch. The benchmark also checks that
13 simultaneously requested summaries split into batches of 12 and one, and
that offscreen and Full rows wait until their bodies are needed.
When copying the benchmark into a revision that predates protocol 193 to collect
comparison data, set `SEDES_MEASURE_LEGACY_TURN_SUMMARIES=1` for that run.
A live publication carries its text.
Keep summary text out of diagnostic reports.

The table compares protocol 192 (`f555d4f9c`) with protocol 193 in the same
Chromium fixture. Each cell shows the earlier and later value. Response and
checkpoint sizes are decoded JSON bytes. Retained bytes come from the
inactive-store budget. Display timing measures the first animation frame
containing the correct DOM. Counts and byte totals repeated across two runs.
Timings are one sequential sample per revision and varied between runs.

| Thread and view | Summary requests | Summary response bytes | Checkpoint bytes | Retained bytes | First SSE (ms) | First / all displayed (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Empty, cold Full | 0 → 0 | 0 → 0 | 44,166 → 44,173 | 43,958 → 43,965 | 42 → 49 | 85 / 85 → 118 / 118 |
| Ten original replies, cold Full | 1 → 0 | 975 → 0 | 57,738 → 57,745 | 57,539 → 57,546 | 38 → 24 | 116 / 116 → 95 / 95 |
| Ten summaries, cold Full | 1 → 0 | 1,035 → 0 | 57,738 → 58,674 | 57,539 → 58,475 | 29 → 48 | 103 / 103 → 125 / 125 |
| Ten summaries, cold Summary | 11 → 1 | 2,695 → 1,473 | 57,738 → 58,674 | 57,539 → 59,755 | 27 → 27 | 170 / 190 → 174 / 174 |
| Ten summaries, warm Summary | 11 → 0 | 2,695 → 0 | 0 → 0 | 57,539 → 59,755 | 66 → 70 | 123 / 135 → 93 / 93 |

The warm reopen resumed with a current cursor. Both runs delivered zero replay
event bytes in this fixture.

The trace starts at the first accepted in-app navigation, before route
publication, store retention, and React work. It records navigation source,
store start or reuse, EventSource creation, response headers, snapshot receipt
and JSON parsing, server runtime/snapshot/encode/write timings, normalized
store apply, React commit, two animation frames, and stream-live state.

An opted-in EventSource adds `diagnostics=thread_load`. Every successful stream
attempt may emit one `thread-handshake-diagnostic` event immediately after the
server flushes SSE headers, before replay or checkpoint delivery. The client
records it as `server_handshake_timing_received` with:

- `requestId`: the server-generated request UUID, matching `X-Request-Id` and
  `[delivery-thread-load]` / `[delivery-thread-handshake]` records; `null` if no
  valid UUID is available;
- `routeSetupMilliseconds`: route work before runtime acquisition;
- `runtimeAcquireMilliseconds`: time awaiting the shared runtime (zero for an
  unbound thread); and
- `requestToHeadersMilliseconds`: total monotonic time from entry into the thread
  event route through the server's header-flush call. This is a server write
  boundary, not proof that the browser received headers.

This closes the timing gap for `caught_up` / `replayed` resumes. It is a separate
observational event, not a normalized conversation envelope, and requires no
snapshot recapture. It shares the optional frame headroom/drop behavior below.
Malformed diagnostic frames, invalid UUIDs and observer failures cannot alter
streaming or recovery. Client opt-in belongs to the browser's existing diagnostic
settings; server stderr output additionally requires the operator-owned
`SEDES_DEBUG_DELIVERY` flag. No conversation authority or persisted state changes.
All compiled backends use this implemented outer timing boundary, including
their supported local and persistent-sidecar paths. It does not expose provider identities or claim to split
backend/sidecar acquisition into RPC phases.

After an initial or
replacement snapshot written during that handshake, the server may emit one
separate `thread-load-diagnostic` event. It contains closed timings, counts,
and byte sizes; it is never part of the normalized snapshot and cannot select
scope or behavior. Later live replacements remain ordinary events, and clients
without the query receive no diagnostic event. Optional telemetry is dropped
when the response lacks write-buffer headroom.

`runtimeAcquireMilliseconds` is the shared backend/runtime bucket and can
include a cold provider history read. A large gap after snapshot receipt instead
points toward JSON/schema/store/render work. The trace also records aggregate
inactive-store caching and eviction information, not content.

A classified bootstrap failure adds one `thread_load_failed` entry for that
attempt with the normalized error code, retryability, and server request ID.
It contains no thread content, path, provider code, or exception. Terminal
failures do not produce repeated entries because their EventSource is closed;
retryable failures produce at most one entry per attempt and no more than three
automatic retry attempts before explicit user action.

### Seek on send

Seek diagnostics records bounded viewport, content, target, spacer, animation,
resize, and lifecycle measurements. High-frequency scroll samples record only
scroll position and animation state, avoiding extra layout measurements on the
animation path. Seek entries stay in the copy buffer and are not forwarded to
the console. It can remain off while thread loading is investigated.

### Streaming

Streaming diagnostics records each content-free thread item-upsert arrival,
including its safe item kind/status, encoded character count, and gap from the
previous arrival on that EventSource. It separately records the intended and
actual running-turn batch delay, batch size and apply/derive duration, streamed
text commits by character count, and animation-frame gaps of 50 ms or more.
It never records response text, event IDs, thread IDs, tool details, or replay
cursors.
High-frequency streaming entries stay in the bounded copy buffer and are not
forwarded to the Android console, so console bridging does not distort the
timings under investigation.

For a desktop/mobile comparison, enable the category on one client at a time,
clear the buffer, watch one short response, and copy the log immediately.
Near-zero SSE arrival gaps after a long pause indicate transport/WebView
delivery batching. Timely arrivals followed by a late batch timer or expensive
apply indicate main-thread scheduling/store work. Timely commits followed by
`animation_frame_delayed` entries indicate delayed main-thread animation
callbacks. Browser-managed smooth scrolling can continue while those callbacks
are blocked, so these entries alone do not prove visible scroll stutter.

Copied entries omit prompts, conversation text, tool inputs/results, thread
IDs, paths, cursors, configuration, credentials, and raw errors. Thread loading
may include a server-generated per-request UUID for correlation. They include
an ephemeral attempt number, durations, counts, byte sizes, browser user agent,
viewport metadata, and device pixel ratio.

## Console-only client delta warnings

For older per-delta performance warnings, enable one browser profile without a
rebuild:

```js
localStorage.setItem("sedes.debug.client", "1");
```

Disable it with:

```js
localStorage.removeItem("sedes.debug.client");
```

`[client-delta]` warnings report work above 8 ms: store batch size/applied
count/resnapshot state and transcript layout cost/item count. Current sites are
`ThreadClientStore.ts` and `Transcript.tsx`.

## Investigation loop

For recurring **Reconciling thread** or **Backend disconnected** banners with a
persistent sidecar, enable `SEDES_DEBUG_DELIVERY` on main and capture one full
occurrence. Find the first `[delivery-attachment]` failure for the affected
environment before the lifecycle changes. A receipt/acknowledgment failure or
heartbeat timeout can make main discard an attachment while SSH and the native
provider process remain alive. A later byte-stream exit can be the consequence
of that discard rather than its cause. Compare the local attachment IDs,
generations, timestamps and close-request records before interpreting an exit
as an external transport failure. Reconnect admission/handshake failures are
separate from the event that lost the original attachment. Main-side RPC
durations include remote processing and transfer; they do not alone locate a
stall in the native provider. Main-only attachment diagnostics require no remote
restart or operation replay. The additional remote heartbeat and event-loop
evidence requires the private daemon opt-in above and one supported daemon
restart to activate it.

For heartbeat investigation, correlate the same request UUID on the sending
and receiving peers. Compare request admission/frame queue/write stages,
receiver request/handler/response queue/write stages, and sender response parse
with byte/frame backlog and `[delivery-event-loop]` samples on both processes.
A delay before a frame write points to local queuing/backpressure; a delay after
the receiver observes the request can be compared with that daemon's loop lag;
a written response followed by late parsing can be compared with main's loop
lag. These are observations, not proof of a physical network failure. Durations
use each process's monotonic clock; wall-clock timestamps across hosts can be
skewed, so do not subtract remote and main timestamps as a precise transit time.

The transport/session observations apply to SSH and outbound environments,
including Pi remote workspace operations and Claude sidecars. The persistent
runtime stage/receipt observations are Codex-specific. Local Pi, local Claude,
and Grok do not gain a new persistent-runtime diagnostic path.

1. For initial-load or mobile latency, enable Thread loading diagnostics,
   clear the buffer, open one thread, wait for paint/live state, and copy the
   log. Classify time as runtime, transfer/parse, store, or render/paint.
2. For uneven live text, enable Streaming diagnostics, clear the client
   buffer, reproduce one response, and compare SSE arrival gaps with batch,
   commit, and delayed-frame entries.
3. For mutation latency, enable `SEDES_DEBUG_DELIVERY`, restart, reproduce
   once, and compare the `[delivery]` total with its runtime, queue, capture,
   and RPC steps. For Claude, `[delivery-dispatch] step=conversation.submit`
   ends when Claude dequeues the input (its native `started` lifecycle frame),
   not at the model's first output. With unchanged settings it includes one
   runtime call (send). A long step means the input waited behind a turn Claude
   started itself, or the runtime reported no dequeue and acceptance fell back
   to the first stamped output.
4. If events arrive promptly but draw slowly, use the console delta warnings
   and browser long-task reports.
5. For a slow switch with no replay, compare the client interval from
   `event_source_created` to `response_headers_received` with
   `server_handshake_timing_received.requestToHeadersMilliseconds` from the same
   attempt. A large runtime bucket directs investigation to the existing
   `[delivery-thread-load]` and backend/RPC records; a large route bucket points
   to main-server setup. A short server duration with a long client interval
   places the unexplained time outside the measured route: browser connection
   queuing, pre-route server scheduling/middleware, transport/proxy delay, or
   delayed main-thread event dispatch. It does not establish which one.

   Match the server-generated request UUID in server logs and the browser Network
   panel. Inspect the request's Queueing/Stalled, connection/TLS, and Waiting/TTFB
   phases without exporting cookies or authorization headers. Compare several
   read-only measurements through the usual proxy and directly to the loopback
   server; do not expose a new public listener. A consistently slow proxy path
   with a fast direct path points outside Sedes; slow direct requests with a
   large runtime bucket point inside acquisition. Keep client/server wall-clock
   skew in mind; compare durations, not unsynchronized absolute timestamps.
   The export cannot retroactively recover missing server timings for an older
   attempt. A disconnect-to-reconnect pause is a separate interval from request
   latency and should be measured separately.

6. Measure repeated initial attachment separately when runtime establishment
   is suspect:

   ```sh
   npm run measure:thread -- THREAD_ID --repeats=3 \
     --url=http://127.0.0.1:4784
   ```

   Restart Sedes immediately beforehand only when the first sample must be a
   guaranteed cold runtime attach.

7. Remove every flag after collecting bounded evidence.

`measure:thread` is read-only. The separate live streaming smoke mutates the
selected installation and leaves its created provider conversation behind; see
[Operations](../operator/operations.md#live-smoke-and-measurement-commands).

## Adding diagnostics

New diagnostics require:

- an explicit environment, localStorage, or settings gate;
- bounded, reviewable fields and stderr/console or bounded-buffer output;
- no behavior, persistence, API-authority, or event-semantic change; and
- a matching update to this document.

Do not document a flag before its implementation lands. Keep host service
names, database surgery, incident measurements, and provider-state anecdotes
in supplemental operational context rather than this portable reference.


## Repeatable browser performance measurements

Run the opt-in Playwright workload through the normal disposable-server
coordinator:

```sh
env -u NODE_ENV npm run measure:browser -- --repeat-each=3
```

With a known-current build, add `--prebuilt`. Do not rebuild assets or run other
CPU-heavy checks while collecting samples. The benchmark is separate from the
default E2E suite and uses synthetic provider-shaped Codex history; it does not
start a live provider or read personal sessions. Desktop and narrow-screen
Chromium profiles exercise initial loading, expanded history, streaming, and
composer/scroll interaction. Both narrow-screen profiles use CPU throttling.
The `mobile-voice` profile also mounts the Android voice fixture and changes the
viewport height from 844 to 500 pixels and back as a reply streams. It checks
that the composer meets the dock and the dock stays at the viewport bottom.
The stream sample records how many of the two resizes settled while the newest
turn was still in progress (`resizesDuringStream`). Its style, layout and longest
task times include those checks. Compare this profile across builds with the
same number of overlapping resizes.
Measuring actual keyboard animation and input latency requires Android.

Each invocation prints its isolated `test-results/e2e-runs/run-*` directory.
Summarize repeated trials, or compare two runs, with:

```sh
node scripts/performance/summarize-browser.mjs RUN_DIRECTORY [AFTER_RUN_DIRECTORY]
```

The browser report attachments contain content-free timing/count JSON and
screenshots of synthetic data. Compare the same workload, build mode, Node and
Chromium versions, and CPU profile on an otherwise idle host. Use repeated-run
medians; the benchmark checks behavior and reports timings without imposing
machine-specific latency gates. Setup opens the app before timing, so the thread
reload uses warmed frontend assets and a seeded runtime; this is not a cold
provider-history benchmark. Initial loading retains the normal 10-turn window,
then the workload explicitly loads all 100 turns. Screenshots and diagnostic
export run outside timed phases. Heap samples are not taken after forced GC
and must not be interpreted as leak evidence. Browser task/script/layout time, long tasks,
frame gaps, DOM counts and heap usage help distinguish CPU improvements from
transport or rendering delays.

Two offline CPU benchmarks isolate narrower costs:

```sh
env -u NODE_ENV node --import tsx scripts/performance/normalized-turn-upsert.ts
env -u NODE_ENV node --import tsx scripts/performance/event-hub-replay.ts
```

The first applies turn revisions to a large retained normalized history. The
second exercises eviction after the bounded replay buffer fills. Both print
numeric JSON and use synthetic data. Their timings exclude provider/network
work and must not be presented as end-to-end page latency improvements.

For separate CPU attribution, run one profiled trial:

```sh
SEDES_BROWSER_PROFILE=1 env -u NODE_ENV npm run measure:browser -- --prebuilt --grep 'browser performance desktop'
```

This writes DevTools `.cpuprofile` files and aggregate event/history byte counts.
Compare ordinary timing runs with profiling disabled. Automatic Playwright
trace/video recording is disabled for the benchmark because recording large
transcripts adds significant work; the default E2E suite keeps its existing
failure diagnostics.

Measure seek-on-send separately with diagnostics and Chat Atmosphere disabled:

```sh
env -u NODE_ENV npm run measure:browser -- --prebuilt --grep 'seek performance' --repeat-each=3
```

This workload sends through the composer with the initial history window and
then all 100 synthetic turns loaded, checking final message alignment. It writes
`seek-performance.json` with frame positions, frame gaps, scroll requests and
long tasks. The mobile profile uses a narrow viewport and CPU throttling; a
separate mobile-resize case expands the viewport during native scrolling to
exercise keyboard-like geometry changes. Neither uses an actual mobile
keyboard. With `SEDES_BROWSER_PROFILE=1`, it also records CPU/DevTools timeline
profiles, target geometry and scroll writes for attribution. Those additional
measurements perturb frame timings; use unprofiled repetitions for comparisons.
Frame gaps measure main-thread availability, not compositor scroll smoothness:
seek reserves space and asks the browser to animate to the destination, without
per-frame JavaScript scroll writes. Compare actual rendered frames when
investigating motion during a main-thread stall.
The native completion event normally releases scroll ownership immediately.
While a seek remains active, a once-per-second destination check also releases
ownership and focuses the source turn if the browser omits that event; it does not
drive the animation or scan history before arrival.
The reservation also uses the scrollport's CSS container height so viewport
growth cannot temporarily shrink the scroll range before observer callbacks
catch up. The resize case checks for backward movement as well as final alignment.

Inline transcript images and diagrams use the message scrollport's CSS
container height. Avoid restoring a resize-updated inherited media-height
property: even a small composer-height change can then restyle every loaded
message during a seek, including conversations without inline media.
