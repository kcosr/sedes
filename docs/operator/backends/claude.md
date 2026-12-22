# Claude backend

Sedes integrates Claude through the exact-pinned
`@anthropic-ai/claude-agent-sdk` 0.3.319 package in a managed local
worker or persistent SSH/outbound sidecar and an operator-selected Claude Code
executable. Claude Code owns authentication and native conversation history; Sedes provides its normalized thread workflow, durable controls, and
recovery records.

Choose Claude when you want to use a Claude Code subscription on the local, SSH, or outbound execution host, permission modes and prompts, native skills, recorded token usage, and image
input in Sedes. Compare it with the other integrations in the
[backend support matrix](index.md). Backend maintainers should also read the
[Claude integration contract](../../internals/backends/claude.md).

## On this page

- [Prerequisites and authentication](#prerequisites-and-authentication)
- [Quick configuration](#quick-configuration)
- [Version compatibility](#version-compatibility)
- [Topology and ownership](#topology-and-ownership)
- [Permissions and security](#permissions-and-security)
- [Capabilities](#capabilities)
- [Account quota](#account-quota)
- [Manual compaction](#manual-compaction)
- [Current limits](#current-limits)
- [Safe verification](#safe-verification)
- [Troubleshooting](#troubleshooting)
- [Opt-in live verification](#opt-in-live-verification)

## Prerequisites and authentication

- Run Sedes on Linux x64 or macOS arm64/x64.
- Ensure the execution account resolves Node.js 24.18 or newer as `node`.
- For SSH, configure an OpenSSH host alias and a supported Linux or macOS sidecar host.
  The SSH account must have access to the workspace, provider installation,
  and provider home; authentication must already work unattended.
- For outbound, accept a Linux or macOS host as described in [Outbound hosts](../outbound-hosts.md).
  Its Claude runtime also requires Node.js 24.18 or newer, even though the connector
  and Files runtime can run on Node.js 22.19. Native Windows Claude is unsupported
  because its worker supervisor requires POSIX process groups.
- Install Claude Code in the target execution environment. By default the
  worker resolves the first executable `claude` on the service account's
  `PATH`. Set the optional `executablePath` only
  when you need to override that lookup; an override must be its canonical
  absolute POSIX path.
- Leave `configDirectory` blank for the execution account's normal Claude
  configuration. Sedes uses that account's `CLAUDE_CONFIG_DIR` when set, otherwise
  `$HOME/.claude`. An explicit `configDirectory` overrides both and must be a
  canonical absolute POSIX path. The worker validates the selected provider
  home and executable before opening SDK authority. When neither override is
  configured, Sedes leaves `CLAUDE_CONFIG_DIR` unset for Claude and its SDK
  helpers, preserving Claude's native default behavior.
- Authenticate that exact installation under the execution account: the local
  Sedes process account or the selected remote account.
- Use a first-party `claude.ai` subscription login. Sedes rejects API-key-only
  and API-key-overridden authentication and has no pay-per-token fallback.
- Defaults resolve in the selected execution environment: the local Sedes
  service account or the remote account. A remote target never uses the
  main server's `HOME` or `CLAUDE_CONFIG_DIR`.

The Agent SDK is bundled with Sedes. You do not need to install it separately
or configure an SDK directory; the optional configuration directory selects
Claude's login/settings/session home.

For multiple enabled Claude backends in one execution environment, set an
explicit directory for each. This lets Sedes distinguish their native stores;
a backend using the default cannot share that environment with another Claude
backend. Stop any retained conflicting runtime before starting a replacement.

Sedes's npm post-install step removes the SDK's unused optional platform
executable packages. It retains the SDK library and uses your separately
installed Claude Code executable. This reclaims installed disk space; npm may
still download and cache those packages. Installs using `--ignore-scripts` skip
this cleanup; run `node scripts/prune-claude-executables.mjs` afterward if needed.

Check the selected executable as the service account before starting Sedes:

```sh
claude auth status
```

The admitted status must report a first-party subscription login with no active
API-key credential source. Claude's user, project, local, and command-line
settings remain external operator policy; Sedes does not rewrite them or copy
Claude credentials into its database.

## Quick configuration

Add a **Local machine** or **SSH host** environment, or accept an outbound
Linux/macOS host, in **Settings → Environments**, then add **Claude** for that
environment in **Settings → Backends**. Make these choices explicitly. The [legacy fixture](../../../config/legacy-import/server.claude.example.json)
is only for offline conversion:

1. Leave the executable and configuration directory fields, under
   **Advanced** in the backend editor, blank for the target account's normal
   installation. Sedes finds `claude` on its `PATH` and selects
   `CLAUDE_CONFIG_DIR`, otherwise `$HOME/.claude`, for provider state.
   Set `executablePath` or `configDirectory` only when overriding those defaults.
2. Define the required top-level `modelPolicy`.
3. Set `allowedModes` for backend permission-mode launch and selection admission.
4. Select a conservative target default; `bypassPermissions` can never be the
   default.

Claude policy matchers can constrain native model IDs and reasoning efforts.
They reject `providerIds`, because Claude's normalized provider value is a
Sedes connection namespace rather than a reviewed native provider identity.
All enabled targets on one Claude backend share one execution environment
and Claude configuration namespace. See [Configuration](../configuration.md)
for the complete schema and model-policy behavior.

For remote execution, grant optional `directory_browser`, `workspace_files`,
`composer_attachments`, or `agent_tools_cli` only when needed. These are
independent of Claude runtime admission. All provider paths resolve on the
remote host. Previously disabled remote definitions stay disabled until you
explicitly enable them; their IDs and native session bindings are retained.

## Version compatibility

Sedes pins one SDK profile: `@anthropic-ai/claude-agent-sdk` 0.3.319. It admits
stable Claude Code releases at or above 2.1.287, except for explicitly excluded
known-bad releases.

The minimum release remains 2.1.287; the tested-through release is 2.1.319.
SDK 0.3.319 retains the required query/control contract and adds bounded startup
failures for unavailable required sandboxing, an invalid initialization order,
and invalid configuration. These failures expose no native paths or details. Native results for tools stopped
while running retain their interrupted status in both live and reopened history.
SDK 0.3.296 introduced a pre-prompt CLI version in the initialization response,
organization-policy startup failures, and explicit subagent message identity.
Sedes retains its existing startup and fork behavior; upgrading the SDK alone
does not remove the startup marker. Releases below the minimum fail admission.

Sedes' startup message still reaches the model with the first prompt after
each start, on the reviewed 2.1.287, 2.1.296, and 2.1.319 releases. Claude Code labels
it `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]`, followed by Sedes'
marker "Sedes session start marker. It contains no request." Earlier builds
sent no text, which Claude Code shows as "(no content)". Claude sometimes takes
the first prompt to be that non-user message and refuses it or treats it with
caution. The marker makes this less frequent but does not prevent it. Sedes'
live tests on 2.1.283 used `claude-sonnet-5` at low effort:

- A first prompt asking Claude to run two shell commands was refused in 6 of
  16 runs with the marker, against 10 of 11 with no text.
- A first prompt asking only for a fixed reply was refused in 0 of 16 runs,
  against 2 of 11.

Only the first prompt after a start carries the label. If Claude refuses it,
send the prompt again.

Claude Code 2.1.287 remains admitted on local and remote execution hosts.
For the newest reviewed runtime behavior, update the selected executable to
2.1.319. A release below 2.1.287 fails backend startup with a runtime version
error.

The reviewed runtime baseline is Claude Code 2.1.319. A newer admitted stable
release produces a structured advisory while continuing to use the pinned
SDK profile and behavioral checks. This warning is not an authentication
failure. Prereleases and releases older than 2.1.287 fail closed. The minimum
runtime does not move merely because a future SDK package bundles a newer CLI,
and protocol or behavioral incompatibility still fails closed. The pinned SDK
package bundles Claude Code 2.1.319; Sedes never runs it, removes it at
install, and always uses the operator-installed executable.

Upgrade local worker artifacts and persistent sidecars with this server:
Claude requires `claude_runtime@5` and `claude_persistent_runtime@9` for its
worker and remote operations, including the account-quota read. Client
protocol 188 requires a matching browser or packaged-client build.

For the most predictable deployment, pin the reviewed baseline. Before adopting
a newer admitted runtime, deliberately run the opt-in live gate described
below.

Sedes launches Claude Code with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` so
that Claude reports its own run state, including turns it starts itself. The
run-state and input-lifecycle frames Sedes relies on are verified on Claude
Code 2.1.287.

## Topology and ownership

For a local environment, Sedes launches a digest-verified Claude worker as a
child process. For SSH or an approved outbound host, the persistent sidecar
hosts the Claude runtime on the execution host. SSH stdio or the outbound
connection carries the same runtime protocol. The sidecar owns its SDK queries
and Claude processes independently of that attachment. Both paths load the
pinned SDK for discovery, rename, fork, version, and authentication, and read
native history with Sedes' transcript reader. Both run in the selected
filesystem and account namespace.
Claude's login and ambient permission rules remain external operator authority.

Outbound Linux and macOS hosts use the same provider runtime. Native Windows
Claude is unsupported; this does not disable Windows Files, Pi workspace
operations, or Codex. See [Outbound hosts](../outbound-hosts.md) for native prerequisites
and platform validation limits. Native macOS execution must be validated on a Mac; Linux verification does not
establish that evidence.

Idle conversations use Sedes's existing retention period (one hour by default).
Evicting a conversation closes its SDK query and Claude Code subprocess. When
its last query is evicted, the shared worker and supervisor also exit once
history, discovery, and other operations finish. Later use starts a fresh worker;
provider history and backend configuration remain intact. Carrier loss or a main
server restart preserves sidecar-hosted queries and running work. Remote eviction
requires sidecar runtime protocol 8.

Each Claude CLI and probe has its own process group. The outer supervisor
can stop those groups after an inner worker crash. Persistent sidecars also
record them for crash recovery. Unresolved group ownership can prevent a
replacement. Other logins under the same Unix account need no special handling.
Claude Code controls its own tools, so a tool running in a separate process
group may survive a crash or forced stop. Check any affected work before
retrying it. Rebuild the local worker and cleanly upgrade remote sidecars
to install this behavior.

One principal/backend runtime owns the SDK queries admitted by Sedes's shared
conversation-runtime budget for that execution environment. A live Sedes
thread has at most one warm query, and closing a handle does not delete the
Claude session. The provider worker also retains a fixed hard guard of 32
simultaneous queries as a fail-closed resource boundary; it is not an
operator-tunable Claude session policy. Claude Code and its SDK remain
authoritative for native conversation history. Sedes stores only its
application overlay, recovery records, and provider-private binding metadata.

A remote query that main no longer attends does not stay resident
indefinitely. A query that failed is retired once its output is delivered,
and reopening the thread starts a fresh one instead of requiring a backend
restart. A query detached for 30 minutes with nothing outstanding is retired,
and it resumes when the thread is next used. Archive can recover retained output
from the existing remote query and retire it directly from the thread list.
If the connection closes during the initial archive check, Sedes waits for it
to close and reconnects once to inspect the same sidecar. If Sedes cannot
verify the provider's state, the thread stays in the list.
While the query has running work, its archive waits for a later attempt. The sidecar holds at most 32 Claude sessions, fork launches included.
Beyond that, opening a thread or forking fails with a message naming the limit
and asking you to archive or close idle Claude threads in that environment.
These rules require sidecar runtime protocol 18.

A long-lived query keeps answering permission requests and accepting input
indefinitely. It retains exact replay receipts for its newest 16,384 inputs and
delivered permission responses and forgets older settled ones; once it has
forgotten an input, recovery reports an unseen input on the ended query as
ended rather than proven unsent. Rebuild local workers and upgrade remote
sidecars to apply this; no database or protocol migration is required.

Remote queries can remain alive across SSH or outbound connection loss,
connector restart, or main-server restart.
Reconnect reattaches the existing session and recovers retained runtime events
and provider history without resubmitting accepted input. A sidecar service
restart or remote-host loss is a different boundary: native history remains
provider-owned, but an in-flight query may be interrupted and its outcome may
need recovery. Retained recovery output is bounded; exhaustion produces an
explicit query failure instead of dropping output silently.

During a healthy connection, acknowledged completed output is removed from
remote replay once Claude's native history covers it. Completed streaming
fragments and transient progress notices are also reclaimed. This prevents
ordinary completed work from accumulating throughout one long unfinished turn.
Unfinished output, undelivered events, and unresolved decisions remain retained.
Long disconnections or unavailable native history can still reach the retention
limit. History remains provider-owned and is read again when Sedes restarts.
Large history transfers use bounded pages from one short-lived snapshot; an
expired transfer restarts rather than joining pages from different snapshots.

The fix and bounded history transfer require sidecar runtime protocol 12.
Upgrading only main cannot change an already-running sidecar's retention code,
and the old protocol is rejected. Upgrade the sidecar through its supported
lifecycle controls; active-work protection still applies. After that upgrade,
compatible main restarts can reattach to the surviving query as usual.
Reading history through the transcript's true tip requires sidecar runtime
protocol 17, which upgrades an older sidecar the same way.

**Disconnect** detaches main Sedes and preserves remote work. **Stop**,
**Restart**, and **Upgrade and restart** act on the owning runtime/service and
require the current impact check. Active turns, pending permission decisions,
and unsettled results block automatic replacement. Sedes tools that require
main-server authority cannot execute while main is absent. See
[Persistent remote services](../operations.md#persistent-remote-services).

Files, attachment staging, directory browsing, and agent tools require their
own admission in each topology. Managed provider terminals remain unsupported.
Agent tools use either the CLI or the Native surface, where each query loads a
per-query `sedes` MCP server beside the MCP servers from its setting sources
and Claude's permission mode applies to its `mcp__sedes__*` tools. On SSH and
outbound hosts, Native tools run the sidecar's own `sedes` binary and require
sidecar runtime protocol 13. Missing admission does not fall back to another
presentation.

## Permissions and security

Claude permissions appear in Sedes as the private versioned
`claude.permissions@1` feature. They are not Pi tool access and are not a
filesystem sandbox. The backend configuration defines a closed
backend allowlist for launching and selecting these modes:

| Mode                | Operator-visible behavior                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `default`           | Ask when Claude requires permission.                                                           |
| `acceptEdits`       | Automatically accept supported edit operations.                                                |
| `dontAsk`           | Deny operations not already allowed.                                                           |
| `auto`              | Use Claude's automatic permission classification.                                              |
| `bypassPermissions` | Skip ordinary permission checks. Requires explicit approval in the allowlist and cannot be a target default. |

Claude Code can still [ask for approval in bypass mode](https://code.claude.com/docs/en/permission-modes#skip-all-checks-with-bypasspermissions-mode).
For example, a Bash command can trigger a safety prompt when Claude Code
cannot rule out a dangerous removal. Sedes passes that request to you.

The selected model, effort, and permission mode apply together at a turn
boundary. Sedes blocks new work when an observed state cannot safely satisfy
the desired selection instead of guessing or silently substituting values.
Permission prompts become normalized Sedes interactions, including bounded
ephemeral session grants where the SDK permits them.

Every Claude conversation launch receives an explicit mode from the backend allowlist.
When importing without a saved selection, or reopening a session whose saved
mode is no longer allowed, Sedes prefers `default`, then `dontAsk`,
`acceptEdits`, and `auto` in that order. It never selects `bypassPermissions`
automatically; if none of those modes is allowed, launch fails. Native
`permissions.defaultMode` cannot broaden this initial choice. An observed
unrecognized, disallowed, or plan mode still blocks new submissions until an
allowed selection is applied. Launch/submission admission is not a guarantee
that Sedes can constrain every autonomous action of a retained native query.
New threads with an explicit target selection and isolated fork launches keep
their explicit modes.

Claude permission decisions and Sedes execution-environment decisions are
separate. A Claude **Allow once** or session grant authorizes only the SDK
operation it describes. It does not authorize a Sedes application tool to
cross execution environments. Conversely, a Sedes environment approval does
not broaden Claude's permission mode or ambient Claude Code policy.

Plan mode is intentionally unavailable because its reset-producing lifecycle
does not have a durable normalized rebind contract. For the exact permission
and interaction invariants, see the
[internal integration contract](../../internals/backends/claude.md#permissions-and-blocking-interactions).

## Capabilities

The Claude backend can:

- create, discover or import, resume, submit, Steer, Queue, Stop, rename, compact, and
  recover threads;
- choose an admitted native model, reasoning effort, and Claude permission
  mode;
- normalize confirmation, decision, and questionnaire interactions;
- use positively classified nonterminal skills and find them by safe native aliases;
- deliver ordinary text, immutable context excerpts, structured Task
  references, staged files, and native PNG, JPEG, GIF, and WebP image input;
- show the image Claude received when it reads a PNG, JPEG, GIF, or WebP file
  with its built-in Read tool;
- use Tasks, Saved Agents, and eligible automations;
- expose eligible Sedes agent tools in Progressive or Individual mode through
  the generated local CLI or admitted SSH/outbound sidecar CLI relay;
- retain direct main-loop turn usage and separate cumulative pipeline totals; and
- fork an idle thread at its latest successfully completed ordinary turn or an
  exact successfully completed ordinary turn.

Claude Code’s progress notes appear as assistant messages while it works
and when you reopen the thread. Empty thinking blocks in this mode stay
hidden. A live note that accompanies a tool call can trigger a
`turn.progress` notification under your existing settings. Reopening the
thread does not send notifications again.

The skill picker also searches safe alternate names supplied by Claude,
including the directory name of a renamed skill. Selecting a match invokes
its canonical skill name. Direct slash aliases are not accepted; use the
picker or the canonical slash command.

Ordinary staged files are provided to Claude as authenticated paths, not
inlined contents; ask Claude to read the staged path. Recognized images use a
separate validated SDK image-block path and remain available as staged read-only
files. Native image input does not imply provider-output image artifacts.

When Claude's built-in Read tool opens a `.png`, `.jpg`, `.jpeg`, `.gif`, or
`.webp` file (in any letter case), the thread shows a viewed-image row named
after the file instead of a file-read card. It expands to the exact image
Claude received, which may be a resized copy of the file. Sedes stores that
image with the thread, so it stays available after the file changes or
disappears, and a fork or import stores its own copy. A read that failed shows
as failed without Claude's error text. A read Claude answered with text, or
whose image Sedes cannot validate or store, shows no image. Images from MCP or
other tools, and reads inside subagents, are not shown.

Steer sends input at Claude’s next native opportunity, including during active
work, using conversation-scoped delivery. It may join the current turn
or start the next if the current turn has finished. Pending input remains
visible until Claude confirms incorporation. Steer does not interrupt work.
Steer relies on the consumption acknowledgments Claude Code has
sent since 2.1.274, which let Sedes track delivery reliably.
If a server restart interrupts confirmation, Sedes exposes the delivery as
unconfirmed for recovery and retains its original identity. Missing transcript
entries or an empty native queue never authorize an automatic resend. A late
consumption acknowledgment can still resolve that same delivery.
If the original delivery can no longer be tracked, the input becomes a failed
queue item explicitly marked with an unknown outcome. Claude may already have
received it. You can acknowledge the failure or restore the text to review
before deciding whether to send again; Sedes never resends it automatically.

**Stop** also withdraws every steer Claude has received but not started, as
Pi's Stop clears its steering queue, so it no longer runs as the next turn.
On a remote host this includes a steer sent before Sedes restarted while the
Claude session kept running.
Sedes relies on Claude's own confirmation for each withdrawn steer. Its card
then shows it failed and was not sent; restore it to the composer or dismiss
it. Later queued messages wait for that choice, and Sedes never resends it. A
steer Claude had already started stays with the stopped turn. Stop does not
withdraw Claude's own queued work: a background task that finished during the
stopped turn can still start a turn of its own afterwards. Remote hosts need a
sidecar built from this version, which performs the withdrawal (runtime
protocol 17).

Queue is Sedes-owned next-turn work. It is not SDK stream injection and is not
relabeled as Steer. An unconfirmed delivery pauses subsequent dispatch and shows
“Queue paused: an earlier delivery needs reconciliation” above the composer.
Use **Reconcile delivery** to check the original submission; your draft and
later queued messages remain intact while confirmation is pending. If the
remote Claude session that received the message has ended and its history
shows no acceptance, the message becomes a failed queue item marked with an
unknown outcome: Claude may still have received it. Review the conversation,
then dismiss it or restore its text to send again. Later queued messages wait
for that choice, and Sedes never resends it automatically.

On the reviewed 2.1.287 runtime, native background inventories keep subagents
and commands visible after the main response finishes. Ordinary Send remains
available. Live or uncertain background work blocks automatic idle eviction;
remote runtime impact checks include known background work. Transport loss
invalidates the displayed inventory until authoritative state returns.
Subagent terminal notifications produce separate transcript rows retained in
scoped Sedes receipts because SDK history does not retain those notifications.
This feature does not expose child transcripts or individual task stop controls.

When a background task finishes, or another Claude session hands work back,
Claude can start a turn on its own. Sedes shows that turn as running, offers
**Stop** for it, and does not retire or evict the runtime while Claude works.
A message sent during that turn joins it as Steer or runs as its own next turn;
the turn's output is never attributed to that message.

Automatic **Turn completed → Send to thread** covers a distinct, successful parent reply to an observed background `Agent` launch. This includes a custom agent whose definition selects background execution. Claude must report that the matched launch actually ran in the background, and the task completion and parent result must identify the same run. SDK 0.3.319 with CLI 2.1.332 supplied these identifiers in a loopback probe. Sedes checks the identifiers on the selected executable at runtime. An admitted CLI that omits them still shows the reply in history but skips automatic delivery.

Automatic delivery covers the initial background run. If the parent sends more input to a running child with `SendMessage`, by task ID or by its launch name, use **Notify** on the resulting parent reply. The same applies when the parent resumes a completed child. Shell jobs, workflows, schedules, monitors, external messages and peer hand-backs also require manual delivery for provider-started replies.

Sedes must keep the parent’s runtime attached from launch through the final reply. A browser can disconnect during that interval. A backend reattach with lost evidence, restart or eviction prevents automatic delivery of that wake. Reopening the conversation still permits manual **Notify**.

When Claude automatically compacts a long conversation, the thread keeps every
earlier turn. **Conversation compacted** marks the point where it happened and
expands to the summary Claude continues from. A turn that was running when
Claude compacted it keeps its prompt and settles normally.

If the Claude process running a turn is lost (for example, the server, worker,
or sidecar stopped mid-turn), the next launch marks that turn interrupted with
a notice instead of leaving it running. A reattached remote query that is still
running is never marked. **Stop** ends with Claude's result. If Claude reports
that it is idle without one, the turn ends a second later, and otherwise after
30 seconds.

## Manual compaction

For an idle Claude conversation, choose **Thread actions → Compact context**.
The thread must have a bound Claude session, an admitted model and effort, and
an allowed permission mode. Active turns and pending input block compaction.
The same action works on local, SSH, and
outbound Claude runtimes.

The selected model, effort, and permission mode apply before Claude starts
summarizing, including settings changed since the last turn. Sedes waits for
Claude to confirm those settings before sending the compaction request.

Claude writes its own summary. Earlier turns stay visible, and
**Conversation compacted** expands to that summary after completion and after
reload. Compaction also updates session statistics and the available fork
points: Claude can resume a fork only from a turn after its latest summary.
If Claude has nothing to compact, the action completes with a notice and no
new marker. Automatic compaction remains Claude's own decision.

Each native query retains at most 256 full compaction receipts. A persistent
runtime retains those receipts across query resumes and reserves at most 64 MiB
for all compaction receipts. When a limit is reached, another compaction is
refused before it starts; earlier summaries remain readable. Restart the idle
Claude runtime through its normal management controls to clear its receipt
journal. Sedes keeps these limits because the runtime must retain accounting
and exact request evidence until its ownership ends.

Sedes waits for the outcome of the exact compaction request. If a connection
or process failure leaves that outcome unknown, recover the existing operation
before retrying; Sedes does not send it again automatically. Typing `/compact`
in the composer is not supported; use the thread action.

## Current limits

Claude does not support:

- plan mode, reset-producing commands, terminal-only commands, or unclassified
  slash commands;
- active-source forks or latest-provider-snapshot forks;
- forks from attachment-ended structured-output turns;
- forks from turns before Claude's latest compaction. Claude Code
  resumes only from its compaction summary, so a later fork copies that summary
  instead of the earlier turns;
- guaranteed file-history or attachment fidelity across a native fork;
- provider-output image artifacts;
- the shared Pi `set_tool_access` action; or
- managed terminals.

Unavailable operations are omitted from capabilities and fail closed at the
backend boundary. Claude's generic **Fork** action resolves the newest completed
turn, only while the source is idle, and records an inclusive completed-turn
boundary. Transcript and agent-tool forks select an exact completed turn. A
turn Claude cannot fork at shows why on its fork action, and a generic **Fork**
whose newest completed turn is such a turn fails with that reason instead of
forking an older turn.

Forking also waits while Claude reports background agents or commands running in
the source, because a fork copies history only. A fork of an earlier turn whose
background work had not finished by that point is allowed. The child shows a
notice that the work was not carried into it; any results are in the source.

Sedes creates the fork with one short Claude Code launch that has no tools,
hooks, MCP servers, or setting sources and denies any permission request. The
launch does not start a model turn; if Claude starts one anyway, Sedes stops it
and the fork fails.

Claude Steer targets the conversation; it does not provide Codex’s exact-turn
guarantee. A separate interrupt-and-send action is not exposed.
The [internal integration contract](../../internals/backends/claude.md) records
the complete reasoning and recovery rules.

## Safe verification

After startup:

1. Confirm that the backend is healthy and exposes the expected models and
   efforts.
2. Create a disposable thread with `default` or `dontAsk` permission mode.
3. Send one small text turn and wait for its terminal result.
4. Reload the thread and confirm that the user turn, response, usage, and
   terminal state remain stable.
5. Send another disposable turn and test **Stop**.
6. Exercise a permission prompt separately before enabling a broader default.
7. If staged files are needed, verify an ordinary file-read request and a
   supported image input independently.

For SSH persistence, additionally use a disposable remote thread to verify
that a turn survives a lost SSH connection and a main-server restart, then
reattaches to the same native session without duplicate input. Test permission
recovery and Stop separately. Do not infer these properties from a local gate.

These checks consume provider capacity. Keep prompts small, use a disposable
workspace, and do not use sensitive files merely to validate connectivity.

## Troubleshooting

History acquisitions retain their worker through every page, including after
the last live conversation is evicted. Abandoned reads expire after two minutes
of inactivity. For repeated `claude_runtime_history_snapshot_expired` errors
after reconnecting, update both the server and the execution sidecar; resetting
or deleting the native conversation is unnecessary.

| Symptom                                                      | Checks and resolution                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend is unavailable at startup                            | Confirm the target account's `PATH` resolves `claude`, or verify the optional canonical `executablePath` override; also check the selected provider home (`configDirectory`, then the execution account's `CLAUDE_CONFIG_DIR`, then `$HOME/.claude`), worker artifact admission, executable permissions, and runtime compatibility. Inspect the bounded diagnostic code for worker, version, authentication, or initialization failure. |
| Authentication is rejected despite a working interactive CLI | Run the configured executable's `auth status` as the selected local or remote execution account. Confirm first-party `claude.ai` subscription login, remove active API-key overrides, and verify the selected provider home and the environment visible to that account.                                                                                                              |
| SSH runtime does not reconnect                              | Check the environment connection preference, exact SSH alias and account, remote Node installation, sidecar compatibility, and ownership/recovery status. Use **Connect** after intentional Disconnect; do not substitute local provider paths. |
| Runtime version is rejected                                  | Use a stable Claude Code release at or above 2.1.287. Prereleases and explicitly excluded releases fail closed.                                                                                                                                                                                                                    |
| Runtime is newer than tested                                 | This is advisory for an otherwise admitted stable release. Use 2.1.319 for the reviewed baseline or deliberately run the opt-in real-Claude gate before adopting the newer CLI.                                                                                                                                                    |
| No models or efforts are selectable                          | Confirm native initialization and catalog success, then inspect `modelPolicy`. Claude matchers use model IDs and efforts; `providerIds` are invalid.                                                                                                                                                                               |
| Initialization times out on a healthy installation           | Investigate slow CLI startup first. If appropriate, increase `initializationTimeoutMs` within its supported one-to-120-second range; do not hide authentication or version failures with a longer timeout.                                                                                                                         |
| The worker reports query capacity exceeded                   | The fixed 32-query worker guard indicates that too many Claude queries remain resident in one execution environment. Close or archive idle threads and inspect runtime retirement if capacity does not recover. Attaching the same native session twice is denied independently.                                                   |
| "The remote Claude runtime already holds its maximum of 32 sessions" | The sidecar's Claude runtime holds 32 sessions and fork launches. Archive or close idle Claude threads in that environment and retry. Detached quiescent queries retire after 30 minutes on their own. A query with running background work or an unanswered permission stays resident until that work settles. |
| A permission mode is missing                                 | Compare it with the backend `allowedModes`. `bypassPermissions` must be explicitly allowed and can never be the target default.                                                                                                                                                                                         |
| Plan-mode tools appear or a reset command is selected        | Use a reviewed CLI/profile and keep those commands disabled. Sedes rejects `EnterPlanMode`, `ExitPlanMode`, and other reset-producing forms.                                                                                                                                                                                       |
| An ordinary file is visible but its contents were not used   | Sedes sends the authenticated staged path, not the file body. Ask Claude to read it explicitly; native images use a separate SDK image-block path.                                                                                                                                                                                 |
| History ends at an older tool call, or a fork cannot be verified | Earlier versions read history with the SDK's leaf heuristic. It stops at a parallel tool call once Sedes' startup message is the newest transcript row. Upgrade main and any SSH or outbound sidecar to runtime protocol 17, then reload the thread. |
| Reopening a thread that was never sent to fails with "Session ID … is already in use" | Earlier versions launched a new session because the SDK reports no metadata for a transcript holding only the startup message. The current version resumes any existing transcript. |
| Earlier turns disappeared, or a "This session is being continued…" message appeared as a prompt | Claude compacted the conversation automatically. Earlier versions stopped reading at the compaction. Upgrade main and any SSH or outbound sidecar to runtime protocol 17, then reload the thread. |
| A turn shows "Claude Code stopped before this turn finished" | The Claude process running that turn was lost, and a fresh launch found the turn unfinished. Check the server, worker, or sidecar logs for the stop; resend the prompt if its work is still needed. |
| Fork is missing                                              | The source must be idle and the boundary must be an exact successfully completed ordinary turn. Attachment-ended structured-output boundaries, turns before Claude's latest compaction, and active sources are unforkable. The fork action's reason names the cause. |
| Fork is unavailable while background work runs               | Claude reported background agents or commands still running in the source thread, or has not reported them yet. Wait for them to finish, or stop them, then fork. |
| A fork failed or is waiting for recovery                     | The server log line `Fork <thread> creation (aborted, <code>)` or `(needs recovery, <code>)` names the failure and its cause. `claude_fork_launch_refused*` means Claude Code did not start. `claude_fork_history_mismatch` means the child's copied history differs from the selected turn, and the log names both counts and the first differing messages. Use **Recover fork** to retry, or **Discard this fork** to abandon an unfinished fork without retrying it. **Start a new fork** is not offered when the same fork would fail again. |
| A reset thread's permission prompt disappeared               | **Force reset** answers pending prompts as denied at Claude before it replaces the runtime. Resend the request if its work is still needed. |

Use [Debug diagnostics](../../developer/diagnostics.md) for safe inspection.
Do not attach Claude credentials, complete provider payloads, or native
transcripts to an issue.

## Opt-in live verification

The real-Claude suite consumes the authenticated subscription and provider
capacity. It is not part of routine verification. Run it only when deliberately
approved:

```sh
env -u NODE_ENV npm run test:real-claude
```

The gate uses `claude-haiku-5-5` at low effort and checks the model before
sending a prompt. Its no-tools profile verifies basic
streaming, persistence, usage, and reopen behavior. Its native-history case
also reads a resumed transcript that has parallel tool calls, and reopens a
thread that was never sent to, then twice more after its first reply, checking
that no phantom turn appears. For the parallel calls, it enables only the
Bash tool with three exact pre-approved `sleep`/`echo` invocations, in
`dontAsk` mode inside a disposable workspace. Its persistent-runtime case
uses real worker stdio and local framed sockets to verify active-turn completion
after main-client disposal and reattachment without resubmission. It does not
verify a remote SSH or outbound host, or its login. Passing the suite also does not claim live
verification of every tool projection, image, subagent, skill, or permission
path. Its Native-tools case launches the built `sedes` provider CLI, so run
`npm run build` first.

For implementation ownership, history projection, terminal receipts, input
correlation, agent-tool injection, forks, and recovery, continue with the
[Claude integration contract](../../internals/backends/claude.md).

## Current context

The composer and ordinary Session stats use Claude's lightweight context summary
and transcript counters even when recorded accounting is disabled. Context is
an estimate against Claude's effective auto-compaction window. Read failures or
query/model/compaction changes clear old estimates without interrupting work.
Rebuild local workers and upgrade remote Claude sidecars with this server:
the worker requires `query.context_usage`, and the persistent runtime requires
`claude_persistent_runtime@9`. Context telemetry itself needs no browser
protocol or database migration; follow the current upgrade requirements above.

## Account quota

The thin composer bar shows the configured backend account's remaining included
quota. On a thread set to use Fable, the bar shows its matching weekly allowance,
even when another limit is lower. For other models or when Claude supplies no
matching Fable window, the bar shows the lowest remaining account-wide window.
Hover, focus, click, or tap the bar to see the selected window first, followed
by the other reported limits and reset times. A five-hour row appears only
when the account reports one.

The first attached thread starts an automatic prompt-free check of the backend's
subscription. Attached threads share a five-minute refresh timer. When another
thread attaches or reopens, the execution host checks whether it uses the
subscription from the cached reading. Matching threads can display the bar
and switch models without waiting for another refresh. A custom API endpoint,
credential override, or unverified login prevents the bar from appearing.

Sedes skips the local session activity breakdown. Claude Code may report
cached values. The timestamp records when Sedes received its report. Missing
or expired readings disappear, and an unavailable quota leaves the conversation
usable.

Agents with the **Quota** tool can also request a fresh check of the configured
backend login without an open thread. A check can temporarily start a worker
and connect to an enabled remote backend. It creates no conversation and sends
no prompt. Rebuild the Claude worker and remote sidecar with this server for
on-demand checks. Older Claude runtime versions fail capability negotiation
before any request reaches the host. Claude supplies no
stable account identifier to the tool, so a reading alone cannot prove that
the account has stayed the same between checks.

For a resolved Opus, Sonnet or Haiku model, the tool also checks the matching
weekly model allowance when reported. For example, if Opus has 0% remaining
and the account has 70%, an agent checking that Opus model sees 0% effective
quota. When no matching allowance is reported, these models use the account
windows. Fable requires a matching version or family allowance. Use a thread
read or specify the model ID when deciding whether to dispatch work.

## Recorded usage

Claude records direct main-loop turn usage separately from cumulative usage and
estimated cost across the actual SDK query lifetime. The reply popover labels
**Main agent only**; broader query-pipeline/subagent totals and cost stay at
session scope. Message evidence is replaced by covering result evidence, not
added twice. Model information is preserved where the source reports it.
The current normalizer still classifies result facts as partial, although the
SDK defines their counts as per-turn main-loop usage. Correcting that conservative
classification is deferred until stable replay receipts can be upgraded without
conflicting with previously saved evidence; it does not indicate detected loss.

Reattaching the same retained query preserves accounting identity. A new query
lifetime is a separate epoch, and a recorded conversation reset ends its segment.
Claude Code continues a resumed or forked query's cumulative totals from those
its transcript saved; Sedes counts each query only from where it started, so
earlier turns are not counted again. When that starting point was not observed,
the query's work before its first observed result is left out and marked
partial. Totals recorded by earlier Sedes versions for resumed or forked
threads can include earlier turns twice and are not corrected.
A decrease without proven reset stays a conflict. Existing retained replay and
ordinary history can reconcile available evidence; unrecoverable gaps remain
labelled. Legacy Claude ledger totals have unknown coverage and appear separately
from newly recorded totals. Request counts remain unavailable when native fields
count model rounds or messages instead of requests.

Captured values live in the main Sedes database and remain readable without
opening a provider session. See [recorded usage](../../user/conversations.md#view-recorded-usage)
for the UI and [backups](../operations.md#state-upgrades-and-backups) for retention.
