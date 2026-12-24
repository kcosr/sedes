# Codex backend

The Codex backend connects Sedes to Codex app-server while keeping Codex's
native protocol and identifiers behind Sedes's normalized conversation
contract. Choose it when you need explicit sandbox, network, approval, and
reviewer settings; structured questions; Goal or Fast mode; native generated
images and viewed-image snapshots; or an operator-owned app-server reached
locally or through SSH.

For provider-protocol, history, recovery, and feature implementation details,
see the [Codex backend internals](../../internals/backends/codex.md). For a
cross-backend comparison, see the [backend support matrix](index.md).

## On this page

- [Prerequisites and authentication](#prerequisites-and-authentication)
- [Configure Codex](#configure-codex)
- [Version compatibility](#version-compatibility)
- [Supported topologies](#supported-topologies)
- [Capabilities and limitations](#capabilities-and-limitations)
- [Safe verification](#safe-verification)
- [Troubleshooting](#troubleshooting)
- [Opt-in live verification](#opt-in-live-verification)

## Prerequisites and authentication

Every topology requires an already authenticated Codex installation. Sedes
does not perform Codex login, store provider credentials, or copy the native
Codex store into application state.

For a Sedes-owned stdio backend:

- run the standalone Sedes server on Linux x64 or macOS arm64/x64, or use
  Electron Managed Local on Windows arm64/x64, under the operating-system
  account that owns the intended Codex authentication and native store;
- configure the canonical absolute default working directory; Sedes resolves
  `codex` from the service account's `PATH` unless the optional canonical
  `connection.channel.executablePath` override is present;
- ensure the executable is a regular executable file whose version command
  reports one stable `codex-cli` version; and
- keep `HOME` and an optional `CODEX_HOME` consistent with the account used to
  authenticate Codex.

For an external endpoint, you own the daemon, account authentication, native
store, upgrades, and restart policy. Sedes verifies the runtime version during
initialization but never launches or restarts that daemon. TCP WebSockets also
require a per-connection-generation capability bearer loaded from an
appropriately named `SEDES_CODEX_*TOKEN*` environment variable or an
owner-protected absolute file. That bearer protects the app-server endpoint;
it is separate from Codex account authentication.

On Windows, Sedes-owned Codex processes preserve the execution account's
standard profile, application-data, temporary-directory, and executable-discovery
variables so configured MCP subprocesses can start. Provider credentials and
process-loader overrides are not inherited. After upgrading this fix, rebuild
and upgrade Windows execution sidecars (or Electron Managed Local), then restart
the affected Codex backend. MCP startup failures appear as thread warnings;
inspect the host's Codex configuration and native diagnostics for details.

A remote target requires a working OpenSSH host alias, an admitted persistent
sidecar, and a workspace beneath a saved remote root. Its provider endpoint and
credentials resolve on that execution host. Files, attachments, and Sedes CLI
tools require their explicit capabilities; the provider transport grants none.

## Configure Codex

Add **Codex** in **Settings → Backends**. Choose its environment, provider
connection ownership and transport, model policy, execution-policy ceiling,
and target defaults. Credentials stay in approved host-scoped environment or
protected-file references; Settings never returns their values.

Local connections support owned stdio, external Unix sockets, and authenticated
TCP/TLS. Remote connections use a persistent sidecar on the selected host, with
separately admitted provider runtime and workspace-operation authority. Keep all
targets for a backend in one environment and create a new backend identity for
a different provider store or endpoint.

The [schema-10 examples](../../../config/legacy-import/README.md) document explicit
legacy import. They are not current startup files. Use
[Configuration](../configuration.md) for Settings ownership and conversion.

### Model and execution policy

The top-level `modelPolicy` controls model and reasoning admission. The
provider-private `moduleConfiguration.policy` controls the execution-policy
ceiling. Codex policy matchers may constrain native model IDs and reasoning
efforts but reject `providerIds`: the normalized provider value is a Sedes
connection namespace, not a reviewed native provider identity. The obsolete
`moduleConfiguration.policy.models` field is rejected.

`catalog` adds no Sedes model restriction. An allowlist admits only matching
model/effort selections. A denylist removes matches but deliberately admits
future unmatched catalog values; use a constrained allowlist for a closed set.
Sedes filters the live catalog, does not fabricate configured entries or
substitute defaults, and rechecks the effective tuple before provider work.
Existing disallowed selections remain readable and visible as unavailable
until repaired. See
[backend model policy](../configuration.md#backend-model-policy).

The target provides defaults. Each thread stores the desired model, reasoning,
service tier, sandbox, network, approval policy, and approval reviewer for its
next create or turn. A fork also needs a complete allowed tuple that the child
can apply. The detailed authority rules are in
[Codex execution settings](../../internals/codex-thread-execution-settings.md).

## Version compatibility

Sedes supplies the exact generated `0.180.0` app-server protocol profile from
its compiled Codex backend. Operators do not select that profile in Settings.
Sedes independently probes and admits stable Codex executables at or above
**0.177.1** for app-server, managed TUI, and Codex CLI research.
Build metadata does not affect version precedence. Prereleases,
malformed versions, versions below the floor, and explicitly excluded releases
are rejected.

Finish active Codex work, including pending forks, then update the Sedes server
and execution sidecars together. You can keep your supported executables. If you
plan to upgrade Codex, update Sedes first. Older Sedes parsers can reject
paginated history from Codex 0.178.0 and newer. In particular, the Sedes
0.179.0 parser rejects ordinary replies and saved assistant messages served by
Codex 0.180.0, even in threads created with older releases.
Remote execution requires Codex runtime protocol **6** on both ends.
The shared sidecar capability remains `codex_runtime@2`. Sedes rejects
sidecars that use an earlier Codex runtime protocol.

With Codex 0.180.0, eligible OpenAI `workspace-write` sessions can default to
`auto_review`, which routes eligible requests to the Codex reviewer agent.
Sedes sends its saved reviewer on resume. On first import, check the native
thread's effective reviewer. If installation policy allows only `user`, Sedes
cannot adopt an imported `auto_review` setting for new work.

Restored threads and forks keep the source thread's saved native provider when
the native default changes. Sedes validates their model, reasoning, input
modalities, and Speed offers against that provider's catalog. Start a new thread
to use the new default provider.

Releases newer than the 0.180.0 tested-through threshold are admitted with an
installation advisory. They do not gain capabilities merely because of their
version. Managed TUI uses `moduleConfiguration.tuiExecutablePath` when present;
otherwise it resolves the first `codex` on the execution environment account's
`PATH`. Saving a new executable path applies to the next managed TUI launch. An
open TUI keeps its process and viewers. This policy is the same for a directly
run server and Electron Local.
The command is version checked on every Start; user-owned bytes are not pinned.

Codex 0.180.0 can show a deprecation notice for some `--config` overrides in
the managed TUI and CLI research. It still applies those settings. Sedes uses
overrides shared by the supported versions, so you can leave your personal
defaults unchanged.

Paginated history uses the stable `thread/turns/list` and `thread/items/list`
routes. Sedes validates caller turn IDs, item revisions and optional turn
metadata within the Codex backend. Opening the managed TUI during a reply
preserves the text already streamed to chat when Codex repeats the start of
the current item. If Sedes reconnects during a reply on Codex 0.177.1, it
can refresh history repeatedly as new text arrives. The reply may only
be visible once it finishes. Codex 0.179.0 and 0.180.0 replay the unfinished item
on resume so Sedes can show the partial text immediately.

Account updates and quota responses accept `hc_consumption`,
`law`, and `finserv`. The quota display labels these plans Enterprise.

Native item timestamps remain available in the existing transcript timing fields.
Completion token counts, version 1 moderation display metadata, MCP registration
scope, section changes, read-state metadata, and executor environments remain
provider-private. MCP registration scope keeps warnings for identically named
servers independent. Native sections do not move
Sedes threads between groups; read-state does not replace Sedes completion
attention. Audio URL/file references, including function-output audio, remain
metadata only: playback and audio attachment submission are unsupported. Required
human command approval and additional native executor environments remain
unsupported. Inline generated PNG images remain available; file-backed generated
images remain unavailable without native byte-retrieval authority.

Sedes validates prompt wellbeing results and generated-image
metadata in live items and saved history. Both fields stay private to the
backend. Image metadata shares the binding's JSON limits, including 65,536
entries per array, 10,000 keys per object, and 200,000 JSON nodes per message.
Exceeding these limits can prevent a live notification or history page from
decoding, even if Codex accepts the metadata.

Sedes launches owned app-servers and managed TUI commands with `--strict-config`.
Remove `features.incremental_tools_legacy_gcp` before upgrading to Codex 0.180.0.
Strict configuration rejects the retired key even when set to false.
Also remove `tools.client_search_provider` and
`features.hosted_search_policy` from native Codex configuration if present.
Remove the retired `auto_review.extra_policy` and
`auto_review.experimental_policy_template` settings as well. Move enforced
additional review rules to `guardian_extra_policy` in managed `requirements.toml`.
Apply these changes on each execution host. Use the native clock where
`features.current_time_reminder.clock_source = "external"` was set without an
external time provider.

The compiled profile is persisted for diagnostics and runtime-generation
integrity; it is not a request to install or launch that Codex release. See
[protocol and release admission](../../internals/backends/codex.md#protocol-and-release-admission)
for the parser and generation contract.

## Persistent Speed

Follow the [server and sidecar upgrade requirements](#version-compatibility).
Managed-terminal settings handoffs require `codex_managed_tui@3`.
Browser and packaged clients use `codex.fast_mode@3`. Sedes requests only the
three Speed flags for the loaded thread. Codex 0.180.0 filters the catalog
before pagination. Earlier supported versions may return the complete catalog.
The same model and installation restrictions apply in either case.

Sedes automatically adds the native experimental `step_model_switching` flag
to sessions it creates, including fork and later provenance-qualified cold
resume. It leaves global `config.toml` and daemon startup flags alone and keeps
Codex's under-development warnings. An already loaded session may retain its
old flag configuration until it naturally reloads; Sedes does not force an
unload or restart. Independently created sessions do not receive the override.

A selection persists for future Sedes turns and can publish to the next eligible
model step of the exact Sedes-started active turn. The current step keeps its
captured settings. External daemons support this when Sedes owns the turn.
Provider publication is separate from inference use.
Native subagents and Goal continuations inherit native defaults, which converge
only while safely idle. Continuous Goal work can defer convergence. Independent
native writers and delayed frames from replaced connections can change those
defaults; Sedes's explicit root-turn tier protects its newly started root turn.
See [Speed authority and recovery](../../internals/codex-thread-execution-settings.md#speed).

## Supported topologies

| Topology                    | Ownership                                                                    | Environment | Route assurance                                                                             | Managed TUI | Files                        |
| --------------------------- | ---------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------- | ----------- | ---------------------------- |
| Process stdio               | Sedes owns executable, process group, and native-store lock                  | Local       | Canonical executable/workdir plus version probe                                             | No          | Local                        |
| Unix WebSocket              | Operator owns daemon/store; Sedes owns client                                | Local       | Owned `0700` parent and owned `0600` filesystem socket, rechecked per generation            | Yes         | Local                        |
| Authenticated WS/WSS        | Operator owns daemon/store; Sedes owns client                                | Local       | Loopback-only plaintext or platform-verified TLS plus per-generation bearer                 | Yes         | Local                        |
| Persistent sidecar runtime | Sidecar owns its runtime/client; an external daemon remains operator-owned | SSH or outbound | Exact environment/service identity and provider transport admission on the execution host | Yes, for an external daemon when the sidecar negotiated managed-TUI operations | Separately granted operations |

Sedes does not start, stop, restart, or edit the global configuration of an external
Codex daemon. It establishes availability through the normal connection and
initialization handshake. Disconnecting a client does not prove that a
provider turn was cancelled. External connections do not claim a Codex
native-store lock.

### Sedes-owned stdio

Sedes canonicalizes and prepares the executable and working directory, probes
`--version`, starts app-server over stdio, and requires the initialized
app-server user agent to report the same semantic-version precedence; build
metadata may differ. Sedes owns the complete process group and native-store
lock. It forwards a closed environment set plus normal `HOME`; an explicit
`codexHome` adds `CODEX_HOME`, while omission preserves Codex's normal default.

All configured profiles share one concurrent app-server client generation in
the principal/backend runtime. Logical Sedes threads do not create a daemon
each. Shutdown first requests graceful cancellation and closes stdin. Sedes
escalates to TERM and KILL if needed and verifies the group has ended before
releasing its store lock. Independently detached tools may outlive a forced
stop. Windows retains Job Object supervision.

After the last retained conversation is evicted (one hour by default), Sedes
releases the shared runtime once outstanding operations finish. Owned stdio
exits; an external UDS/TCP server keeps running and only Sedes's connection
closes. Backend configuration stays enabled, and later use starts or reconnects
the runtime on demand. If an external client's graceful close fails, Sedes can
reconnect after forcing that client's channel closed and confirming closure.
Creating or attaching another conversation prevents idle teardown.
Sidecar-hosted work survives main-server and carrier disconnects;
unacknowledged outcomes and retained remote threads prevent idle retirement.
If the sidecar itself is replaced, for example after the host container
restarts, Sedes rebuilds the backend once the replacement is ready and open
settled threads reattach. Threads with an interrupted turn or an unresolved
Send, Stop, question or goal action stay disconnected until you review them
and restart the Codex backend; their inputs are never replayed.
Remote eviction requires sidecar runtime protocol 8.

#### Stdio store recovery

When a sidecar reports a native-store refusal during startup, inspect
`.harness-codex-runtime.lock` under the resolved `CODEX_HOME` on the execution
host. The directory coordinates Sedes instances. An independently operated
Codex app-server can use the same store without taking that lock.

- `codex_native_store_already_locked` means a recorded owner appears live.
  Identify it from its service records and leave its work running.
- `codex_native_store_stale_lock_requires_operator` means Sedes cannot
  safely retire the saved claim. Older locks contain only a PID and nonce.
  Inspect the exact sidecar, its children and the host that owns the store.
- `codex_native_store_exclusivity_requires_operator` means Sedes established
  that the previous sidecar claim ended. The lock directory still fences
  stdio startup while the operator checks for other users of the store.

Check the configured home and running work through the owning Codex service,
including any other host or container with access to that filesystem.
If another daemon uses the home, coordinate a graceful shutdown with its
operator once its work is idle. After confirming exclusive use, pause
competing Sedes starts, quarantine the inspected lock directory intact, and
retry the existing stdio backend. Its saved connection and thread bindings
continue to use the same native history.

### Local Unix WebSocket

The socket modes are a capability boundary. Sedes requires a canonical,
owner-only parent (`0700`) and owned socket (`0600`). The configured final path
may also be an owned symlink in a canonical owner-only directory, pointing
directly to such a socket; directory symlinks and alias chains remain rejected.
This supports daemon-managed socket aliases without changing the configured
path or its accounting namespace. Sedes captures and rechecks both alias and
target identities around connection and WebSocket Upgrade, and fences a
replacement or retargeted alias. The same validation runs on a sidecar host for
its external Unix endpoint. The external app-server remains alive when Sedes
stops or reconnects.

### Local TCP and WSS

Plain `ws://` requires literal `127.0.0.1` or `[::1]`. `wss://` uses platform
certificate-chain, validity, and peer-name checks with TLS 1.2 or newer.
Non-loopback WSS is not published as a local workspace target because a local
execution environment cannot provide truthful remote path semantics.

Sedes resolves one capability token for each connection generation. It sends
the bearer only in the WebSocket Upgrade `Authorization` header, never in
logs, errors, snapshots, configuration fingerprints, browser storage, or
child/model environments. Other clients holding the same token must be
trusted and should remain passive: Sedes cannot stop them from answering
provider server requests first.

### SSH UDS

For a remote target, the sidecar establishes the admitted provider connection
on the execution host. It retains the runtime across main-server restart or SSH
loss, including bounded creation/submission receipts and pending interaction
state. Reattach identifies the existing provider session and reconstructs from
provider-native history before allowing conflicting new work. It never repeats
an uncertain submit merely because the caller lost its response.

The persistent runtime can use admitted owned stdio, external Unix-WebSocket,
or authenticated TCP/TLS transport. Paths, native store locks, executable checks,
and credentials resolve on that host. Remote app-server clients must be trusted
and passive. Safe upgrade cannot be inferred from an empty sidecar inventory
when an external client may still be active.

Files, terminal, attachment, and agent-tool operations require independent
capability grants even when the provider runtime is healthy. Tools requiring
main's application authority are unavailable while main is disconnected; there
is no offline task or message queue. See
[persistent remote services](../operations.md#persistent-remote-services).

## Capabilities and limitations

A failed native Goal that consumed a routed thread notification is left for explicit **Resume**. Codex supplies no input operation ID on native Goal resume, so Sedes cannot carry the notification’s voice and routing choices into the automatically resumed turn. The automatic retry allowance is preserved.

The current Codex driver supports:

- discovery, import, resume/reattach, and bounded history pagination;
- submit, steer, interrupt, rename, and compact;
- provider-assigned creation and restart reconciliation;
- model, reasoning, service tier, and four-axis execution policy;
- workspace skills, refreshed through Codex when the picker opens or retries;
- provider approvals and structured questionnaires;
- context and token usage;
- selected-turn and latest-provider-snapshot native forks;
- snapshots of local images Codex views, where Files can read them;
- nonblocking follow-up questions in the Questions panel; and
- provider features `codex.execution@1`,
  `codex.fast_mode@3`, `codex.goal@1`, and `codex.tui@1` where eligible.

When Codex temporarily recovers model-provider authentication during a turn,
Sedes shows a warning notice followed by a success notice for that thread.
Those notices do not mean the app-server transport restarted and are not used
as account identity or authorization evidence.

Subagent activity stays inline in the conversation. When Codex supplies the
child's resolved model or reasoning effort, Sedes appends both to that activity
line using the supplied identifiers, for example
`Started /root/reviewer · gpt-6.1-sol · ultra`. A missing
value is labeled unknown; when neither value is supplied, the line has no
settings suffix. The suffix is hidden only when both values match the spawning
agent's running-turn settings confirmed by Sedes's own accepted turn start.
Imported or externally started turns have no such comparison evidence. A
midturn model or reasoning change clears that evidence for later child starts;
settings echoes and policy-only changes preserve it. Each child's creation
comparison is retained within the active Sedes runtime; history without that
evidence shows the supplied settings and never compares them with the parent's
current settings.
These are creation settings, not later model changes or usage attribution.

Async follow-up questions raise a notice above the conversation and a
**Questions** tab beside **Prompts**. Both appear only while questions are open
and open the same panel above the composer. The panel opens automatically on new
questions and on loading a session with pending questions. Closing it is respected
until another question arrives or you reload. Amber question icons in the composer
and sidebar indicate pending questions; the sidebar icon opens the session's
panel. Archiving asks for confirmation and preserves unanswered questions.
Navigate requests oldest first with
the previous/next controls. Clicking a suggested answer sends it immediately;
**Other…** reveals a text box for a custom answer. Questions without suggestions
have a **Write an answer…** control. Answers to other questions in the same
batch remain pending until answered or dismissed.

Clicking an answer immediately shows a **Sending** row and preserves your
composer draft. The reply can steer an eligible running turn even with work
waiting in Queue. Otherwise it starts a new turn when idle or waits in the
queue if immediate delivery is unavailable. Its status follows the confirmed
delivery state until the reply appears in the transcript.
**Dismiss** sends nothing and discards the current request's remaining questions.
Once a request is finished, the panel advances to the next. Once none remain,
the panel closes and its notice and tab disappear. Open questions survive later
messages and reloads, and the panel never blocks the running agent. Sent replies
have a compact **Question answered** transcript entry that retains its styling
after reload through Sedes's stored delivery metadata.

Enable **Nonblocking questions** in notification settings to receive an event
when a new batch opens. Imported history does not create a backlog of pending
questions. If structured questions exceed Sedes's bounds, ordinary bounded
assistant text remains visible.

Speed is the closed service-tier feature: Standard, Fast, and Ultrafast. A
model offers Fast or Ultrafast only when the Codex catalog for the signed-in
account advertises that tier, with independent native `fast_mode` and
`ultrafast_mode` feature gates.
Sedes reads the catalog once per Codex daemon generation, so restart the
daemon (or let the next Codex upgrade restart it) to pick up a tier newly
granted to the account. Goal stores one bounded objective and
projects provider-observed lifecycle status; its create, pause, resume, and
clear actions are capability- and revision-checked. Neither is inferred from
model names or free-form provider text.

### Viewed images

When Codex views a local image, the transcript shows a **Viewed image** row
with the file's name (never its directory). If Sedes can read the file, the row
becomes expandable, collapsed by default, shortly after the view completes or
when that history is next loaded; expand it to see the snapshot. The snapshot
shows the file as Sedes read it, not necessarily the exact pixels Codex sent to
the model. Once captured, the snapshot stays with the thread through reloads
and restarts, even if the file later changes or is deleted.

Capture needs Files access to the path in the thread's execution environment:
a local environment, or an SSH or outbound environment whose sidecar has the
`workspace_files` grant. The file's directory must be within that
environment's allowed roots; `/tmp` qualifies only if the policy allows it. The
Files panel need not be open and the file need not be in a visible Files root.
Only PNG, JPEG, GIF, and WebP files up to 16 MiB with a matching extension are
captured, and sensitive files are never read.

Sedes assumes every viewed path belongs to the thread's configured execution
host, because Codex's image-view event does not say which executor read it.
Codex-native additional executor environments, such as a `view_image` call
with another `environment_id`, are unsupported for this feature. Sedes cannot
detect them and may show a same-named file from the configured host, or
nothing.

### Agent tools

Eligible Sedes-created local or managed-SSH threads can receive Sedes tools in
Progressive or Individual mode according to their per-thread agent-tool
policy. On the CLI surface, the shell environment policy installs the
generated Sedes CLI: Progressive uses bounded JSON catalog/describe/invoke
commands; Individual uses the live help hierarchy and named typed commands. On
the Native surface, the thread's config adds a `sedes` MCP server that runs
`sedes mcp` from the same executable, and the shell receives no Sedes
variables. Imported threads, network-disabled settings, a missing built CLI,
an unavailable sidecar/capability, a Windows execution host for Native tools,
or contexts whose isolation cannot be proven receive no tools. For SSH,
`agent_tools_cli` must be enabled on the managed sidecar. Neither surface falls
back to the other.

After a turn finishes or you stop it, you can edit **Agent tools** on the idle
thread. For Native tool selection or presentation changes, Sedes unsubscribes
from that thread. The next resume rebuilds its shell environment and discovers
the current tools before the first model request. No daemon restart is needed.
Sibling threads can stay open. CLI access edits within the same surface and
mode continue to apply live.

Close any Sedes-managed TUI or other Codex client viewing the same native
thread before editing. Another subscription can keep the old configuration
loaded. A bound conversation needs its first message before Sedes can safely
release it. If Codex retains a failed turn as `systemError`, Sedes leaves the
previous settings in place. Retry the edit after a successful turn or after
Codex unloads the thread.

Remote persistent runtimes invalidate retained attach metadata after native
archive changes. [Upgrade existing sidecars](#version-compatibility) before
reconnecting.

The offline `npm run probe:codex-tool-refresh` regression uses the pinned Codex
binary with isolated UDS, MCP, and mock model servers. It checks additions and
removals in the first model request after editing or clearing a populated
catalog. It also checks failed-turn recovery, environment refresh,
unchanged launch configuration, empty threads, presentation
switches, retained subscribers, active turns, and sibling isolation without
calling a live provider. Results are written to
`test-results/codex-tool-refresh.json`.

The MCP server entry is per thread: Sedes never edits the Codex configuration
file or starts daemon-wide servers. Codex keeps the server running while the
thread stays loaded, and unloads idle threads after its own delay. Codex's
approval policy applies to the Sedes tools like any MCP server; with the
default approval mode, read-only tools run without asking and destructive or
open-world tools ask first. On SSH and outbound hosts, Native tools run the
sidecar's own `sedes` binary and require sidecar runtime protocol 13.

### Managed TUI

Managed TUI is available only for eligible external UDS/TCP Codex connections
with the required executable, endpoint, PTY, and execution-policy
capabilities. A local target qualifies when the local execution environment can
prepare the command, the process-visible endpoint, and an owned PTY. An SSH or
outbound target qualifies when the persistent sidecar hosts the Codex runtime
and its runtime channel negotiated the `codex_managed_tui` control and execute
operations; the sidecar advertises that capability only when its native PTY
support loaded. The terminal process then runs inside the sidecar, not on the
Sedes host. Managed TUI also requires `modelPolicy.type: "catalog"`; allowlist
and denylist policies disable it because the interactive client can select a
model without a pre-turn authorization hook. It remains unavailable for
Sedes-owned stdio connections on every topology. See
[Managed Codex TUI](../../internals/codex-managed-tui.md).

Codex 0.180.0 lets you switch sessions inside the TUI during an active turn.
**Stage** and **Send** target the session visible in that terminal. Switching
there leaves the Sedes chat bound to the original thread. Return to that
session or relaunch the TUI before sending it more input.

Sedes does not edit the service account's Codex configuration. Each managed
TUI process receives a closed set of command-line config overrides: automatic
recap is off, Enter submits, Vim mode does not start active, alternate-screen
support remains enabled for full-screen overlays, fullscreen transcript is off,
raw-output mode is off, and
Codex's paste-burst detector remains enabled. Codex still renders its main
surface in an inline viewport. These launch invariants override conflicting
account config; other Codex TUI preferences remain account-owned.

The following boundaries are intentionally unsupported:

- container execution environments;
- managed TUI on Sedes-owned stdio connections, on every topology including a
  persistent sidecar;
- automatic transport fallback or alternate routes;
- moving an existing thread between backends or environments;
- Sedes-managed Codex MCP configuration beyond the per-thread `sedes` server
  for Native agent tools;
- provider `openaiForm` MCP elicitation requests;
- generated-image artifacts other than completed, in-band PNG
  `imageGeneration` results;
- path-only generated-output reads, including through the managed-SSH
  sidecar;
- viewed-image capture from Codex-native additional executor environments;
- durable promotion of ordinary tool-result images;
- image-generation controls and a dedicated image download action; and
- inference of native children or mutation outcomes from approximate matches.

## Archiving conversations

For remote Codex, [upgrade the server and execution sidecars together](#version-compatibility).
Archive uses the existing execution host to check the selected thread even
when another chat is open. A daemon with Goals disabled can still confirm
that an idle thread can be archived.

If **Force reset** already abandoned a message originally sent as **Steer**
on an earlier remote Codex runtime, retry **Archive** with the replacement
runtime connected. The server checks the saved reset and asks the registered
runtime to confirm release of that conversation. You do not need to repeat
the reset. Sedes keeps the original reservation for late replies and never
resends the input.

This recovery requires a reservation with no recorded outcome and one
operation ID shared by the input and Steer. It does not cover a message
first queued and later steered separately. A late result or conflicting
acceptance still blocks recovery, and retrying Archive cannot clear that
evidence. If the server still tracks a replaced sidecar as the owner,
review outstanding work before restarting the backend to reconnect it.
An offline host or other pending work can still block Archive.

Archiving a Codex thread in Sedes also archives its native Codex conversation
by default, including Codex-owned subagents. Ordinary Sedes forks are separate
threads. Codex retains archived history; Sedes reads it by the saved native ID
without resuming the agent. Restoring in Sedes unarchives the native root before
execution resumes. Starting with Codex 0.166.0, native unarchive also restores
spawned descendants, including children archived independently of the parent.
Their Sedes inventory state remains independently controlled by Sedes.

If the runtime for a remote Codex backend was replaced after accepting a turn,
retry **Archive**.
Once the provider verifies release, Sedes can automatically match the earlier
start receipt to the accepted submission. Unknown delivery, conflicting
receipts or outstanding output keep the thread visible.

Set `SEDES_CODEX_ARCHIVE_SYNC=false` in the main server's environment and restart
to disable future native archive requests. The default is `true`; these are the
only accepted values. This installation-owned setting does not disable native
inspection or restoration of conversations archived earlier. Changing this
setting requires no client update.

Local archiving remains available when the provider is missing, removed, or
unreachable. Native synchronization is best effort after the local commit;
failures are logged and do not undo it. A local restore also remains available
offline, and execution retries native restoration when the backend returns.
If a sent native change has an unknown outcome, Sedes retains its existing
recovery guard across server restarts. History stays passive and new work is
blocked until the operator checks the provider and uses **Force reset** to
abandon the uncertain operation. Repeating an archive request does not clear
that guard; local archive and restore controls remain usable.
The main server logs `[native-archive]` with the Sedes thread ID, action, native
state, and whether it changed. A successful local archive response alone does
not confirm the native operation. See [diagnostics](../../developer/diagnostics.md#native-archive-synchronization).

Existing local archives are not swept automatically at startup or deployment.
For a manually selected one-time sweep, submit fresh archive requests through
the existing Sedes inventory API, using each still-archived thread's current
revision. This safely repeats synchronization without restoring the thread or
changing its inventory revision. Review native outcomes in the server log.
Active discovery continues to exclude unknown native archives; known archived
threads keep their bindings and remain readable and restorable.

## Safe verification

After startup:

1. Confirm the expected model catalog and installation advisory.
2. Create a disposable thread and send one small turn.
3. Reload the thread and confirm its history.
4. Test Stop on disposable work.
5. For external transports, perform an operator-controlled daemon restart and
   confirm that Sedes reconnects before relying on the topology.

This smoke check exercises the configured route without invoking the broader
live-provider suite. Preserve any application recovery state if a sent
mutation times out or the transport drops; reconnecting does not make a
mutation safe to repeat.

## Troubleshooting

| Symptom                                                      | Checks and resolution                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owned stdio is rejected before startup                       | Confirm Linux x64, macOS arm64/x64, or Windows arm64/x64 through Electron Managed Local; verify that `PATH` resolves `codex` or the optional canonical override is valid, the canonical workspace path is admitted, executable access is available, and one compatible stable `codex-cli` version line is reported.                                                      |
| A console window briefly flashes when a Windows turn starts  | Current Codex Windows releases may create a visible PowerShell command-safety helper even when Sedes starts `codex.exe` without a console window. This is provider-runtime behavior; upgrade Codex when its Windows child-process fix is available.                                                                                                                    |
| A configured MCP server's tools are missing on Windows      | Upgrade the Windows sidecar or Managed Local server and restart the Codex backend. A configured server must complete its startup handshake before its tools are available; thread warnings identify failed servers without exposing native error details. |
| Codex reports that login is required                         | Authenticate the same service account using its intended `HOME`/`CODEX_HOME`. Sedes does not translate API credentials or perform login.                                                                                                                                                                 |
| Native store is already locked                               | Inspect the reported owner and confirm exclusive use with the store's operator. See [stdio store recovery](#stdio-store-recovery).                                                                                                                                                                       |
| Local UDS fails route assurance                              | Start the external daemon first, then verify that the socket parent is owned and mode `0700`, the filesystem socket is owned and mode `0600`, and the configured path is exact.                                                                                                                          |
| TCP connection receives `401` or `403`                       | Confirm the capability bearer is available to the Sedes service and matches the daemon. It is required in addition to provider authentication.                                                                                                                                                           |
| WebSocket URL is rejected                                    | Plain `ws://` accepts only literal loopback. `wss://` requires platform-trusted TLS, hostname verification, and TLS 1.2 or newer. Use a persistent-sidecar target for a remote execution environment.                                                                                                                        |
| External daemon is unavailable or reports a version mismatch | Inspect the daemon independently, compare it with the admitted stable range, correct the operator-owned service, and restart it yourself. Sedes does not manage external lifecycle.                                                                                                                      |
| Sedes reports `codex_external_client_cleanup_failed`          | Sedes keeps the runtime blocked after it fails to confirm closure of the old client channel. Confirm the old client connection and any associated SSH carrier have closed, then restart the Sedes server or affected sidecar that hosted the connection. |
| Models appear but a thread cannot run or fork                | Check model/effort, service tier, sandbox, network, approval policy, and reviewer against the live catalog and configured ceiling. Sedes does not invent or substitute an unconfirmed value.                                                                                                             |
| An unsupported-effort error persists after changing reasoning | A prewarmed Codex session can retain an invalid request-level effort after a turn selects a supported effort. Settle active work and cold-reload the native session to apply Sedes's saved model and effort. Another Codex client may keep the session loaded after a Sedes restart. See [execution settings](../../internals/codex-thread-execution-settings.md#desired-effective-and-unresolved-state). |
| Managed TUI is missing                                       | It requires an external UDS/TCP Codex connection—local, or hosted by a persistent sidecar whose runtime channel negotiated the managed-TUI operations—plus one completed first submission, healthy endpoint and PTY support on the hosting environment, a compatible operator-installed CLI there, fully representable settings, and catalog model policy. Set canonical `moduleConfiguration.tuiExecutablePath` to override normal `PATH` resolution. |
| Sedes CLI tools are missing                                  | Check thread provenance, network policy, built CLI availability, proven isolation, and—on SSH—the `agent_tools_cli` sidecar capability.                                                                                                                                                                  |
| A viewed image row cannot be expanded                        | Confirm the environment is local or its sidecar has `workspace_files`, the file's directory is within an allowed root, and the file is a PNG, JPEG, GIF, or WebP of at most 16 MiB with a matching extension, outside sensitive paths. Codex-native additional executors are unsupported. Automatic retries are bounded; a later history read or reattach may retry. A captured snapshot is never replaced. |
| A sent mutation times out or the transport drops             | Preserve the application recovery state. Sedes retries only reviewed safe reads and never infers an outcome from title, workspace, timing, or similar content.                                                                                                                                           |
| A reloaded thread contains an older abandoned turn           | Sedes reads paginated history without changing Codex's native store and shows abandoned native `inProgress` turns as interrupted. A stale historical shell does not require Force reset or direct SQL/rollout repair.                                                                                    |

`429` and `503` from an external endpoint are treated as transient overload.
Wait for the operator-owned daemon to recover instead of changing transport
identity. Use [Debug diagnostics](../../developer/diagnostics.md) for bounded
delivery and fork diagnostics. Never include tokens, rollout files, or
provider payloads in reports.

## Opt-in live verification

Codex live suites launch or connect to authenticated provider processes and
can consume provider capacity. They are separate from normal unit and
integration verification. Run the broad local live gate only when that use is
explicitly authorized:

```sh
env -u NODE_ENV npm run test:real-codex
```

The generated-image canary is a further opt-in. It requires the approved
shared UDS endpoint and exact Luna model, consumes image-generation capacity,
and leaves its non-ephemeral native Codex thread retained:

```sh
SEDES_REAL_CODEX_GENERATED_IMAGE=1 \
SEDES_REAL_CODEX_UDS_SOCKET=/canonical/absolute/path/to/codex.sock \
SEDES_REAL_CODEX_UDS_MODEL=gpt-5.6-luna \
  env -u NODE_ENV npm run test:real-codex -- \
  -t "publishes one real generated image"
```

Authorization for this gate must cover both capacity use and retained provider
state. It unsubscribes from the native thread but does not archive or delete
it.

Focused gates exist for agent tools, SSH UDS, and managed TUI. Each has strict
environment and endpoint prerequisites; review the matching gate before
invocation. One topology's success does not live-verify another topology,
transport, generated-image path, or TUI.

For contributor-facing protocol and lifecycle contracts, continue with
[Codex backend internals](../../internals/backends/codex.md).

## Account quota

Codex threads can show a thin line along the bottom of the composer for the
account's last checked included quota. Hover briefly, click, or tap the line to
see the returned quota windows, reset times, and optional plan and account ID.
Only windows supplied by Codex appear; a weekly-only plan has no five-hour row.
The line reflects the lowest remaining percentage among those included-usage
windows. Extra credits and model-specific quotas are not combined into it, and
it never controls whether you can send a message.

Sedes uses the native `account/rateLimits/read` RPC, independently of Provider
Pulse and experimental recorded usage. One in-memory cache serves every thread
and client using that backend. It refreshes when the backend first becomes ready
and every 30 seconds afterward, even with no connected clients. Opening a
thread or quota details does not fetch again. An agent granted **Quota** can
use `sedes_quota_get` to request a new observation between scheduled polls,
even without an attached Codex thread. Concurrent checks share one request.
The tool reports an opaque account fingerprint when Codex supplies an
account ID. Changes to the active login in the running Codex backend appear
on the next successful read. The timestamp identifies the last observation.
Codex caches managed credentials, so an external auth-file change can
require a Codex reload or restart before the RPC observes it.

The timer runs while the backend is enabled. A parked backend can briefly wake
for the read, then park again; external UDS/TCP connections reconnect without
starting the externally owned process. Explicit backend Stop ends polling before
teardown. A stopped server cannot refresh its cache. No quota history is persisted.

A poll that wakes and parks a remote backend changes its runtime generation.
If that happens while a Stop, Restart, or Upgrade confirmation is open, the
existing safety check can require a fresh impact preview and confirmation.

Failed, unsupported, or empty readings hide the line. It also disappears after
ten minutes without a fresh reading or when a returned reset time passes, until
the next successful read. Sedes never assumes a reset has restored
quota. Rebuild remote execution sidecars with this version to enable quota reads;
older sidecars reject the unrecognized method and the indicator stays hidden.

## Recorded usage

Codex records cumulative `thread/tokenUsage/updated` observations on main.
Repeated totals replace checkpoints rather than add another charge. Per-turn
values are conservative differences between continuous, attributable checkpoints.
The first interval of a new turn is included when Sedes observed the previous
turn's checkpoint, its completion, and the new turn's start in that order within
one uninterrupted runtime generation. An idle resume can also establish the
initial boundary: Sedes validates the resume response and observes the restored
cumulative checkpoint before the next turn starts in the same generation. This
lets the first new turn retain its usage when native resume supplies that
checkpoint. Warm paginated resume and persistent read-only reattachment can omit
it; a single-update first turn can then have no attributable usage. Saved
session totals remain intact, but do not prove that no native work occurred
while Sedes was disconnected. Sedes does not reread full history for accounting.
A start alone, a reconnect, or a late checkpoint cannot establish that boundary.
With a proven initial baseline and continuous capture, a completed turn reports
complete usage at **Main agent only** scope. Missing boundaries remain partial
recorded intervals. Unknown model attribution does not make token counts partial.
Capture gaps currently apply to the entire native session. A later disconnect
gap or recovery of capture left active by a Sedes restart can therefore mark
earlier completed turns partial too. Codex does not reconcile those gaps through
history; their saved counts remain available and unchanged.
The latest-call counter is retained as lower-scope evidence, not the whole turn.
Codex can repeat an older latest-call value during rate-limit updates, so a new
turn ID on that notification alone does not make it new turn usage.

Native history provides no per-turn usage backfill. Codex 0.153.0 restores its
cumulative accumulator from the saved rollout on cold resume, including
paginated resume. The pinned implementation is
[`record_initial_history` at revision 41e22fee](https://github.com/openai/codex/blob/41e22fee981a63b3698df7ed36bad393cda24715/codex-rs/core/src/session/mod.rs#L1450),
with [upstream resume fixtures](https://github.com/openai/codex/blob/41e22fee981a63b3698df7ed36bad393cda24715/codex-rs/app-server/tests/suite/v2/thread_resume.rs#L3502).
A restored checkpoint can recover session totals without recovering older turns.
Reconnect and process generation changes therefore preserve the same counter
series. If resumed totals are lower, Sedes retains the last valid value and shows
reconciliation incomplete; it does not invent a reset or charge a new series.
Copied fork baselines are not newly charged. Usage notifications provide no model
or provider attribution, so those dimensions remain unknown. Native child-thread
usage is not included in the parent's counters. Sedes captures child lifetime
counters separately and includes them once in the owning conversation's session
total, with a main/subagent breakdown. Child counters do not affect parent-turn
allocations, even when a child spans several turns.
The pinned implementation updates each session's own counters, and the
[child accounting fixture](https://github.com/openai/codex/blob/41e22fee981a63b3698df7ed36bad393cda24715/codex-rs/core/src/agent/control_tests.rs#L1389)
verifies independent child usage without inherited parent charges.
Previously recorded partial allocations retain their original coverage metadata;
this change does not reconstruct historical turn boundaries.
No billing cost is fabricated from token counts.

Native spawn relationships establish child ownership; unrelated thread events
and ordinary send/wait recipients do not. Both Codex collaboration spawn items
and multi-agent v2 `subAgentActivity` start items establish those relationships.
New children are automatically
subscribed by the shared app-server. Capture follows the admitted runtime
rather than the parent chat handle and retains residency while children run.
Nested children accumulate under the same root conversation.

After a restart, a scoped database query restores known child relationships
when the matching runtime connects, without opening the parent conversation.
Recovery checks loaded threads and uses `thread/resume` with
`excludeTurns: true` only for known loaded children; it does not scan transcripts
or start old unloaded threads. This path does not replay usage. A later cumulative
update recovers the child's session counter; a child that completed during the
disconnection can remain incomplete. Children confirmed idle before disconnect
retain their recorded completeness; a restart alone does not create a gap.
Previously undiscovered children and work
done while the runtime is disconnected are not guaranteed to be recovered.

Captured values live in the main Sedes database and remain readable without
opening a provider session. See [recorded usage](../../user/conversations.md#view-recorded-usage)
for the UI and [backups](../operations.md#state-upgrades-and-backups) for retention.
