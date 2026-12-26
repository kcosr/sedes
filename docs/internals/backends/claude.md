# Claude backend internals

This document defines the backend-private runtime, projection, authority, and
recovery invariants for Sedes's Claude integration. It is intended for backend
maintainers and reviewers. For installation, authentication, configuration,
operator-visible capabilities, and troubleshooting, use the
[Claude operator guide](../../operator/backends/claude.md).

## On this page

- [Runtime and session ownership](#runtime-and-session-ownership)
- [Account quota](#account-quota)
- [Current context telemetry](#current-context-telemetry)
- [Authoritative history and paging](#authoritative-history-and-paging)
- [Semantic projection and terminal receipts](#semantic-projection-and-terminal-receipts)
- [Collaboration and authenticated evidence](#collaboration-and-authenticated-evidence)
- [Creation, binding, and model state](#creation-binding-and-model-state)
- [Permissions and blocking interactions](#permissions-and-blocking-interactions)
- [Inputs, images, and skill correlation](#inputs-images-and-skill-correlation)
- [Agent-tool presentation](#agent-tool-presentation)
- [Fork lineage](#fork-lineage)
- [Manual compaction](#manual-compaction)
- [Recovery and unsupported mutations](#recovery-and-unsupported-mutations)
- [Verification contract](#verification-contract)

The shared backend rules remain normative. Read this page together with
[Architecture](../architecture.md) and the repository's backend integration
[contract rules](../backend-integration-contract-rules.md).

## Runtime and session ownership

The exact-pinned `@anthropic-ai/claude-agent-sdk` 0.3.319 package runs in one
digest-verified local provider worker or a backend-private persistent runtime
hosted by the SSH or outbound sidecar. The Claude worker requires Node.js
24.18+ and POSIX process-group supervision; native Windows Claude is
intentionally unsupported. Windows sidecars omit the Claude runtime capability
while retaining independently admitted non-Claude operations. Runtime selection follows the admitted execution
environment; unavailable remote authority never launches a local worker. Disabled
historical definitions retain IDs and provider bindings until explicitly
enabled. One
principal/backend runtime owns the SDK queries admitted by the shared Sedes
conversation-runtime budget for that execution environment. A live Sedes thread
has at most one warm query. The strict worker and persistent sidecar capabilities
are `claude_runtime@5` and `claude_persistent_runtime@9`. Worker operations are
defined in `src/server/backends/claude/worker/claude-runtime-v5.ts`; older majors
are not accepted.
Closing a handle does not delete its Claude session, and attaching the same
native session twice is denied independently. After a query closes or fails,
the worker keeps its native session reserved until every Claude process the
query launched is proven gone. Closing returns only then, and a reopen waits, so
two Claude processes never write one transcript. Unproven cleanup keeps the
session reserved and fences the worker generation. The worker's fixed maximum
of 32 simultaneous queries is a last-resort execution-environment safety guard,
not a backend configuration surface.

Each persistent command carries the backend instance ID and addresses a runtime discovered by the current controller. A recovery controller can deny a pending permission or replay an already recorded response. Recording a new approval requires the active instance grant. The host checks the installed launch digest and instance generation before starting a worker. After the previous worker’s cleanup is proved and its sessions and commands have settled, the next request can launch a worker with the current executable, timeout and startup variables. The persistent runtime keeps its ID, native configuration directory and settled operation receipts.

The persistent service owns remote queries and their bounded retained events;
SSH stdio or an outbound connection carries the current main-side attachment. Detach does not interrupt
the provider query. Reattach binds the exact runtime, session, and controller
epoch, replays retained events, and restores the live stream. Native provider
history remains authoritative after a service restart; retained transport
events are recovery evidence, not an alternative transcript store.

A remote query stays resident only while it can be useful. Main can evict a
failed handle once it no longer holds usable control authority; failed initial
history loading retains the same owner and control lease for Stop and retry.
The host retires that
query once its events are acknowledged and nothing is outstanding, so reopening
the thread starts a fresh query instead of requiring a backend restart. The host
keeps the admission journal of up to 256 queries it retired, whether after a
failure or once settled, so submission reconciliation still resolves their
inputs. That includes a steer Claude withdrew on Stop whose cancellation main
acknowledged but had not yet reconciled. A later retirement of the same
session merges into its earlier journal. A resident query answers first for
the inputs it admitted, and an input absent from every journal reads as not
sent only when no resident query could still admit it and the journal covers
the whole session, which a resumed query's never does. A query detached for 30
minutes with nothing outstanding (no admitted or running input, no Claude
activity or background work, no unacknowledged event, and no unanswered
permission) is retired and resumes on demand. A query that still holds such
retained work is never retired by eviction, this limit, or `retire`; it waits
for an attachment to apply and acknowledge that work. Archive looks up the existing sidecar service and query under the thread maintenance fence.
The owner verifies application thread, workspace, controller, and startup generation. An idle
query with retained output supplies a bounded, ordered cut without taking a live subscription.
Sedes hydrates the matching history, records task bookends, usage, and application settlement,
then acknowledges those exact sequences and rechecks for new work. A lost final response can
be confirmed from the scoped cut receipt independently of the current query or admission journal. A changed owner or failed application
keeps the archive pending. If the user opens the thread after a failed archive,
Sedes can apply the scoped result from the original query and acknowledge its retained
sequences before ordinary prompts are admitted. An unresolved owner leaves its earlier
unapplied events retained; later ordinary turns keep their normal completion semantics.
Late terminal results retain their complete correlated turn even outside the display window.
The host holds at most 32 sessions and fork launches together. An open beyond that is a
retryable overload whose message names the limit.

Connected replay is reclaimed incrementally instead of waiting for the entire
foreground turn to finish. Exact unacknowledged events stay in the delivery
journal. Fully acknowledged, completely framed streams can be replaced by their
matching complete native messages. Paced history reads then retire acknowledged
complete messages whose native identity and content match provider history.
Unfinished or ambiguous streams, uncovered messages, and unsettled control or
terminal evidence remain retained. Acknowledged transient progress notices are
discarded; replaceable state retains its current value. Pruning after an
acknowledged result keeps Claude's latest run-state and permission-status
frames, because Claude can chain a result straight into a turn of its own with
no idle edge, and a newly attaching main must see that it is still running.

Each retained event counts once toward a query's bound of 8,190 events and
64 MiB, although an unacknowledged message is both a journal and a replay
entry. While no main is attached, a plain streamed delta (text, thinking,
tool-input JSON, or signature) folds into the immediately preceding delta of
the same block if no main was ever offered that frame, live or in an
attachment. Offered frames keep their exact sequences, because a main may have
applied one without acknowledging it yet. Frames that carry a consumption
stamp, time to first token, or any other field never fold. A long turn that
runs while main is away therefore retains a few merged deltas rather than one
frame per token.

The runtime inspection lists the retained sessions that still hold work, live
work first: a running turn (including one Claude started), a pending input or
permission, background activity, or unacknowledged events. A running fork
launch is not a session and never appears in it. Main maps each to
its bound thread and opens it within the runtime budget whenever it inspects
the runtime: within one 30-second maintenance pass of startup, after the
service's controller changes, and for each lifecycle preview. Retained output
is therefore applied and acknowledged without anyone opening the thread. The
same inspection counts running turns, background agents and commands, pending
permissions, and sessions with unacknowledged output for Stop, Restart, and
Upgrade previews.

Cleanup is independent of optional usage accounting. A failed accounting
capture still withholds its event ACK. Disconnect stops connected reclamation;
long outages or unavailable history can still exhaust the existing retention
limits. Cleanup does not change overflow into an implicit provider restart.
Existing attachment response arrays remain immutable while later sweeps remove
entries from the host's replay map. A replacement main loads native history,
then applies retained residual and live output without resending accepted input.

Discovery, metadata, resume, and model catalogs use the official SDK. Native
history is read by Sedes' own transcript reader, described under
[Authoritative history and paging](#authoritative-history-and-paging), in the
worker that holds the transcript. Sedes does not take a global Claude-home
writer lock, mirror native history into its database, or maintain a
persistent or reusable provider-history cache. Bounded transient snapshots
exist only while transferring one history acquisition. Provider-native IDs,
messages, and binding shapes stay inside this backend.

Both executable and config-directory overrides are optional canonical absolute
POSIX paths in the selected environment. Without an executable override, the
worker resolves the first `claude` on the execution account's `PATH` and retains
its canonical path. Provider-home precedence is explicit `configDirectory`,
then that account's `CLAUDE_CONFIG_DIR`, then `$HOME/.claude`. The worker resolves
and validates this authority on the execution host before opening the SDK.
The local worker uses the local service account's environment; the remote worker
uses the remote account's environment, without copying main-host defaults.
The SDK library is part of the verified worker artifact, independent of the
provider home. Provider login and ambient permission rules remain external
operator authority. Runtime admission,
subscription-only authentication, worker build/digest admission, and version
policy are defined in the
[operator guide](../../operator/backends/claude.md#version-compatibility).
Local worker semantics remain independent of remote sidecar lifecycle.

The worker protocol is provider-private. It carries SDK query control,
messages, session discovery, history, transcript presence, rename, and fork,
version and authentication evidence, cancellation, and reverse permission
requests. Shared transport owns framing, correlation, bounds, generation fencing, and cleanup; it does not own
Claude methods, identifiers, history meaning, or policy. An exact worker
protocol/build mismatch fails before SDK authority opens, with no compatibility
decoder or local fallback.

The outer supervisor and inner worker share the managed worker's private Unix
process group. Every SDK CLI, version probe and authentication probe has a
separate private group. A one-shot pipe holds the CLI at a shell gate until
the outer supervisor verifies its leader PID, start time, group and parent,
and acknowledges that identity over private IPC. A persistent sidecar also
records each nested launch before spawn and the verified group before the
gate opens. If the inner worker dies, the outer supervisor still owns every
registered group. If both die, sidecar recovery checks the durable records.

Closing a query first asks the SDK to stop. Sedes allows bounded time for
graceful exit, then sends TERM and, if needed, KILL to remaining members of
each owned group. A leader exit alone cannot release a native session.
Unproven cleanup keeps the session reserved and can fence worker replacement.
Closing a group says nothing about the result of a provider request.
Claude Code manages the tools it starts. A tool in a separate group can
survive a crash or forced shutdown, even if it inherited a CLI pipe. Sedes
bounds pipe drainage and never searches the account for those processes.

Sedes sets `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` for every Claude launch
it makes: local and remote workers, the persistent host, and transient fork
sessions. The value is Sedes-owned, is set where Sedes builds the SDK options,
and overrides an inherited value; it is not part of the admitted per-query
environment. Claude then emits `session_state_changed` (`running`,
`requires_action`, `idle`), which it otherwise suppresses. For every
uuid-stamped input, Claude Code also emits a stream-json `command_lifecycle`
frame: `queued` on admission, `started` when a turn dequeues the input or folds
it into the running turn (before any model request), then `completed`,
`cancelled`, or `discarded`. The position of `started` in the stream places
the input: before the running turn's result it joins that turn, after it the
input starts the next one. `cancelled` before any `started` means Claude
withdrew the input, as Stop does (see
[Recovery and unsupported mutations](#recovery-and-unsupported-mutations)), so
it never ran. After `started`, an interrupted turn ends the inputs it started
`cancelled`; they belong to that turn and its result still stamps them.
`refused` instead means the session's receive-side
policy declined the input before queueing it; it never runs in that session,
so Sedes fails the send as not sent and the persistent owner stops holding it
as outstanding work. The pinned SDK forwards this frame verbatim
without typing it; Sedes validates its exact shape and ignores anything else.
Sedes does not pass `--replay-user-messages`. Its echoes arrive only with a
turn's first model output, no earlier than the `user_message_uuid` stamp, and
it does not echo task-notification rows. The fixture suite
`tests/real-claude/claude-run-state-native.test.ts` pins these frames on Claude
Code 2.1.287.

A send applies model, permission mode, and effort only for an axis that the live
query generation has not already applied and confirmed. Contrary evidence
(a model fallback, a `status` permission mode, or a failed setter) or a new
query generation reapplies it. Main applies persistent-runtime events strictly
in order, but does not wait for each acknowledgement round trip. At most 16
acknowledgements per client are in flight. They name exact sequences, and
`flushMessages` still waits for them. The host answers an acknowledgement
without waiting for the retirement it may allow, which closes a Claude process
and can take seconds, so evicting many queries cannot stall delivery for the
client's other sessions.

Worker permission delivery uses an application-level round trip: after the
worker receives a `can_use_tool` result, it acknowledges the exact query,
request, and tool-use identity before releasing that result to the Claude SDK.
An `adopted: true` acknowledgement commits the exact pending interaction.
When caller cancellation makes the worker generate its own fallback deny,
`adopted: false` instead fails and removes any matching pending settlement.
It is a benign no-op when no expectation exists, as is the positive
acknowledgement for a static no-session deny. A successful write into the worker
stream is not delivery proof; malformed positive acknowledgements or settlement
failure fence the worker generation.

The native namespace key binds the execution-environment ID and the configured
provider-home selector: the explicit directory, or a stable native-default
marker when omitted. Preparation does not resolve a remote filesystem path.
The default marker identifies that environment's execution-account defaults;
the worker resolves the effective home there before SDK use. It never derives
a remote namespace from main-host environment variables. Multiple enabled
Claude backends in one environment must all select explicit directories;
native-default runtime admission also excludes retained sibling workers until
their cleanup completes. This prevents an unresolved default from aliasing an
explicit store. Local worker carrier loss retires that worker
generation, rejects pending permission requests, and fails active handles
closed. A replacement local generation reconstructs from Claude's authoritative
store rather than replaying uncertain writes. Persistent remote workers retain
the separate service-owned lifetime and reattachment contract described above.

The remote Claude runtime keeps its settled command journal when the last native
worker retires. Its next launch can use a saved executable, initialization
timeout, or startup environment after the host proves cleanup and confirms
there are no retained queries, provider operations, or paginated history reads.
Changing the native configuration directory requires a different store identity.

## Account quota

One process-local account observation serves the principal's Claude backend
instance and execution environment. Attaching a conversation schedules the first
automatic read. Concurrent attachments share the read and its five-minute refresh timer.
The last release ends polling, and Stop closes the source before runtime teardown.
The application stream publishes the observations independently of turn events.

The usage control's reply carries no account identity. The worker reads it
through a separate zero-input SDK query under the backend's configured login
and neutral working directory. The execution host compares the subscription
identity of each admitted primary query with that of the quota query. The
account evidence stays on the host. For the lifetime of a reading, its opaque
observation ID lets the worker verify newly attached queries against the same
account without a provider call or timestamp change. The application snapshot
pairs the reading with the Sedes thread IDs whose current queries matched.
Releasing a query removes its eligibility. The worker uses `skipBehaviors: true` to skip the local
transcript scan and projects only included quota. Passive remote checks require
a resident runtime and a query attached to the current controller.

An explicit `quota.get` refresh uses the same private `account_usage` command
with `onDemand` set. The command cannot also carry a membership observation ID.
Main acquires a short normal sidecar lease for a remote refresh, ensures the
configured launch under current policy, and releases the lease on settlement.
Cancellation ends the caller's wait immediately. An in-flight RPC drains
under its own deadline before lease release so the shared carrier stays usable.
The execution host checks controller admission, grant generation and launch
digest before the probe and again before returning results. The managed owner
holds a residency lease across worker initialization and quota lookup. It
retires a cold quota worker when no other lease remains. The worker checks
the CLI release and uses the same supervised, prompt-free query and process
cleanup as the automatic read. An empty verified-session set can supply the
backend-level reading to an authorized agent. It cannot establish a thread
match or publish an account bar. Neither the identity proof nor a derived
fingerprint leaves the execution host.

The Claude adapter projects the next-turn model's ordered match keys. For
Fable the composer prefers the matching version-specific weekly window, then
the family window. The server also retains the next-turn model ID in its private
thread presentation. The quota tool uses this ID or an explicit model ID to
include optional Opus, Sonnet and Haiku limits. It checks the tighter applicable
family or version allowance alongside account-wide windows. The composer still
uses the account-wide line for these models.
See [account quota](../../operator/backends/claude.md#account-quota).

## Current context telemetry

The handle owns a volatile context estimate for its admitted query generation.
After hydration, main assistant completion, and compaction summary, it requests
`getContextUsage({ detail: "summary" })` through the worker or persistent owner.
Summary mode avoids the full report's token-count API call. Only validated
`usedTokens`, `windowTokens`, and `percent` cross the private runtime boundary.
The denominator is Claude's `rawMaxTokens` effective auto-compaction window;
percentage is recomputed from that same denominator.

Reads coalesce, have a five-second deadline, and never occupy send/Stop admission.
Cancelling a read does not close the query. A timed-out native request remains
reserved until it settles because the SDK cannot cancel that individual request.
Compaction, model changes, authority loss and teardown invalidate old estimates;
late responses cannot restore them. Missing telemetry leaves context unknown
without failing the conversation. Persistent reads bind the current service,
controller and startup identity and never launch or reconnect a runtime for the
meter. The worker requires `query.context_usage` in its exact operation inventory;
the persistent closed command union requires `claude_persistent_runtime@9`.

Counters continue to come from the transcript projection. Every `usage_changed`
event replaces the complete context-and-counters snapshot. Neither the context
read nor those counters depend on experimental recorded accounting, and nothing
from this telemetry is persisted as historical usage.

## Authoritative history and paging

Archived threads use `openHistory`, which reads a bounded native transcript
without creating or resuming a Claude query, obtaining source-tool credentials,
or applying settings. Browser snapshots/events, older pages, turn lookup and
agent-tool message reads share this passive path. Each acquisition retains one
immutable transcript cut and private cursors until closed; reads are cancellable
and have a bounded deadline. Viewed images retain their scoped publication
behavior. Native-store access can still require the configured host to be
reachable. Restoring a thread replaces the passive reader before normal execution.


On attach, Claude first arms the resumed SDK stream and publishes an
existing-owner control lease before acquiring a complete provider-history
baseline. A stalled or failed initial history read does not prevent Stop or
create another native query; projection retry uses the same handle. It merges any live messages or
retractions observed during that acquisition. The handle retains the resulting
provider-private value for its lifetime. Reading after start keeps a reattached
remote query's held replay behind the baseline; the read resolves through the
startup message that the launch has just persisted.

Every launch sends Sedes' `shouldQuery: false` startup message, which
Claude Code persists as a meta user row at the transcript tip. From 2.1.280 the
row is marked `queueTranscriptOnly`, but on every admitted release (checked on
2.1.283) the next prompt is still saved as its child, and Claude Code merges the
row into that prompt's user message. The model receives a first text block,
Claude Code's `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]` label followed
by the startup message text, and then the prompt. The label is Claude Code's
rule for a meta message without an `origin`. Sedes cannot remove it, because
every `origin` kind carries other semantics.

The text is `CLAUDE_STARTUP_MARKER_TEXT`, "Sedes session start marker. It
contains no request." Earlier builds sent empty text, which Claude Code shows
as `(no content)`, and models took the prompt to be the non-user message.
The marker only says what it is. It gives no instruction and makes no claim
about the surrounding text, since either would read as an injection from a
non-user source. It lowers refusals of the first prompt without ending them;
the [operator guide](../../operator/backends/claude.md#version-compatibility) gives
the measured effect. Nothing depends on the text. Live
handling matches the message by UUID, readers drop internal meta rows, and usage
baselines use its result. Transcripts with either text read the same. SDK 0.3.274's
`getSessionMessages` picked the file-latest childless row that is not meta.
Parallel tool calls leave childless sibling tool results, so a transcript
ending in a startup message read back only to its last parallel tool call:
forks failed verification, and reconciliation compared against a truncated
chain. SDK 0.3.283 fixes that case, but it walks up from the file-latest
childless main-conversation row of any type. Claude Code can attach a later
system notice to an old row, for example a Remote Control warning written at
the end of a session, and the SDK's read then still stops at that old row.
Sedes therefore reads native history with its own reader. Claude Code
appends each row of the active conversation as a child of the row it last
wrote. Rewind and edit start a new branch from an earlier row and leave the
abandoned branch in the file. The active tip is therefore the last
main-conversation user or assistant row in file order: not a sidechain or
team row, but possibly the startup message or a `<synthetic>` assistant row.
The reader walks `parentUuid` from that tip. Claude Code's `last-prompt` leaf
pointer is not used; it can omit a trailing meta row or name a system notice
attached to an old row.

Apart from the tip and compaction, the reader reproduces the pinned SDK's
projection exactly. That covers preserved-segment relinking at compact
boundaries and re-insertion of off-chain assistant fragments with their
parallel tool results, whether a result names its call by parent,
`sourceToolAssistantUUID`, or `tool_use_id`. It converts eligible
queued-command attachments to the user rows they carried, marked
`isQueuedCommand`. Native `absorbed_mid_turn` bookkeeping chooses delivered
copies by delivery ID or unambiguous source UUID; eligible trailing queued
inputs remain visible without implying acceptance. Explicit undelivered-copy
evidence overrides the reply/trailing heuristic. Completed local commands
remain marked `isCompletedLocalCommand` without counting them as prompts.
External meta origins `peer`, `channel`, `observer`, `observer-activity`, and
`slack-ping` remain visible; internal meta, sidechain, and team rows remain
filtered. It also covers `includeSystemMessages`,
task-notification origin reduction to kind, subkind, and fire reason, the
`is_meta` flag, and offset/limit slicing. Unparseable
lines, including a final line still being written, are skipped as the SDK skips
them. Unlike the SDK, an existing transcript that cannot be read fails the read
instead of reading as empty.

The reader searches only the workspace's own native project directory: the
sanitized canonical path, length-hashed like Claude Code's, or
`CLAUDE_CODE_PROJECT_DIR_NAME` under an explicit `CLAUDE_CONFIG_DIR`. It skips
the SDK's sibling-worktree and legacy hash-prefix fallbacks, because Sedes
rejects a session recorded for another workspace.

A compact boundary has a null `parentUuid`. The SDK, like Claude Code's own
loader, stops there, and Claude Code also drops the earlier rows when it
resumes. What remains is exactly the model's context: the summary, the rows
the compaction preserved (relinked after the summary), and later rows. The
reader returns that segment unchanged, so the SDK's read is always the suffix
of Sedes' read, and prepends the history each compaction summarized. Each
earlier segment continues from the last main-conversation row written before
its boundary, using Claude Code's written parents wherever a relinked parent
points into a newer segment. A row that a compaction preserved therefore
appears once, after that compaction's summary. If the summary is the newest
row, the read continues through the rows relinked after it, as the SDK's leaf
does. Earlier turns keep their identities, so a compaction never re-identifies
them. A native link missing from the transcript still ends the read, as it does
in the SDK. Boundary rows appear only with `includeSystemMessages`. The summary
row keeps the SDK's `isCompactSummary` marker, and a converted queued command
its `isQueuedCommand` marker; the worker protocol carries both under sidecar
wire 18. The SDK's derived `is_meta`, `interruptedByShutdown`, and
`isCompletedLocalCommand` do not cross it.

The earlier segments can be several times the size of the newest one, so only
reads that need them include them: display and paging, submission
reconciliation (an input accepted before a later compaction lies in an earlier
segment), and fork checkpoints and verification. Persistent replay reclaim
reads only the newest segment with the Sedes-private `resumableOnly` read
option, which is never passed to the SDK: replay holds only the live query's
output, and rows a later compaction summarized stay retained until their
turn's result prunes them. On a synthetic 79 MB transcript with 16 segments,
this cut the reclaim acquisition from 59 MB to 3.7 MB; the whole file is still
parsed. Earlier segments share the acquisition bounds below, and a history
beyond them fails the read explicitly instead of dropping earlier turns.

Native history transfer uses byte-bounded pages from one captured native read.
A private random acquisition ID binds continuation offsets to that snapshot,
session, and read options. Provider appends, compaction, replacement, and
truncation after capture cannot splice different histories into one acquisition;
a subsequent acquisition reads the current canonical history. This is transfer
consistency, not an atomic history/live-stream cursor.

Each worker retains at most 32 transient acquisitions sharing a 256 MiB budget
of serialized-equivalent rows. A single acquisition is also limited to 262,144
messages. Each owns detached projected rows plus byte sizes; it does not retain
a second encoded copy or reread and reproject the full SDK history for every
page. The reader still materializes the whole transcript before these limits
apply, so neither the wire bound nor the retained-row bound caps transcript read memory,
concurrent incoming materialization, or JavaScript heap size. The stopped host
applies the same transfer lifetime to its captured shutdown baseline. That
baseline holds each resident session's full history within one 64 MiB budget.
Sessions with live work or unacknowledged events are captured first, because
a main hydrates them from the baseline to drain that work; if one does not
fit, the unforced stop fails before the worker closes. An idle session that
does not fit keeps only its metadata and transcript presence, and a read of
its history fails retryably until the replacement runtime serves it.

Pages target 4 MiB and at most 8,192 messages; an individual message may occupy
a page up to the existing 32 MiB encoded response ceiling. Oversized records
fail explicitly. Completion, page failure, or owner disposal releases the
snapshot. Snapshots expire after 120 seconds without a continuation; there is
no fixed total lifetime while valid pages advance. Least recently used snapshots
are evicted only when admitting an acquisition would exceed the shared count or
byte budget. Background replay maintenance uses a private acquisition flag
and skips with a retryable busy result whenever admission would evict an
existing snapshot. It cannot repeatedly expire a foreground reader; foreground
acquisitions retain the LRU policy. This flag is scoped to the acquisition and
is never forwarded to the SDK. Missing or expired acquisitions restart in full at most twice;
sustained capacity pressure can still fail an acquisition explicitly.

Native reads proceed independently, with at most 32 in flight. A caller stops
waiting after 30 seconds or owner disposal, and late completion cannot install
a snapshot. Native history reads have no cancellation: a timed-out read continues
to occupy its native-read reservation until it actually settles. Exhausting all
32 reservations returns a retryable busy error; a single slow reader does not
block unrelated acquisition or foreground reads. Maintenance iterates validated
pages without collecting full history, and captured snapshots are never reused
for a new acquisition.
The private page response replaces the old whole-history response under sidecar
wire 12; there is no dual-shape parser, persistent transcript copy, or snapshot
reuse across acquisitions.

Latest and older browser pages are byte-adaptive whole-turn projections over
that acquisition. Loading an older page does not reread the provider.
Live updates are projected from an incrementally maintained provider-private
eleven-turn tail, while the complete native acquisition remains available for
older-page reads.

If the newest turn alone exceeds the normalized transfer window, the latest
snapshot retains its user message and newest items with one deterministic
omission notice. This presentation bound does not close the SDK session.
Requesting the same complete oversized turn as a history page fails only that
page request. More generally, normalized page overflow does not fence an
attached query.

Sedes marks a compaction only where Claude Code wrote its summary row; it
does not infer a boundary from folded history. Provider history is the durable
transcript authority and is reprojected as bounded whole turns after restart or
generation replacement.

Targeted turn lookup scans the retained authoritative messages newest first.
It projects only the matched whole turn together with its durable terminal
receipt. It never rereads the SDK or walks normalized older-history pages, and
it distinguishes exhaustive absence from caller-bound exhaustion.

## Semantic projection and terminal receipts

Claude's native interruption sentinels (`[Request interrupted by user]` and
`[Request interrupted by user for tool use]`) arrive as timestamped user-role
messages containing one text block, without an origin or synthetic flag. The
projector recognizes that exact native shape following an existing turn, marks
that turn interrupted, and omits the sentinel from chat messages and user-input
ordinals. The original prompt remains the completion correlation target, so the
following `aborted_streaming` or `aborted_tools` result can persist its receipt.
History reconstruction recognizes the same shape even when the result receipt
was never saved; runtime reset therefore cannot recreate a phantom active turn.
Explicit origin metadata, authenticated Sedes input-operation UUIDs, string
content, and quoted or mixed content remain ordinary messages. SDK history
does not distinguish an unannotated external input that exactly copies the
native sentinel shape; that reserved shape is interpreted as native control
history. A late interrupt acknowledgment never overwrites a settled run state.

When Stop lands while tools run, Claude Code writes an `is_error`
`tool_result` for each call it stopped and then the tool-use sentinel. Each
stopped call carries one of Claude Code's exact stop results as its string
content: `The user doesn't want to proceed with this tool use. The tool use was
rejected …` for a running or queued call it aborts and for a permission prompt
still open, or `The user doesn't want to take this action right now. …` for a
call that reaches execution after the interrupt. Either can end with Claude
Code's memory correction note. Claude Code itself recognizes exactly these four
strings as its stop results. Claude Code 2.1.281 through 2.1.283 write the same
text live and in the transcript. The rows also carry a structured result
(`User rejected tool use`) and a denial kind (`user-rejected`), but the denial
kind has a different shape live (`tool_result_meta`) and in the transcript
(`toolDenialKind`), and neither field crosses the worker protocol. The text is
on the message that both the live path and the history reader already keep,
so Sedes matches it exactly: the whole string, with no prefix match and no text
inside array content.

A tool batch is the tool calls of one assistant message, whose results can
arrive between its rows. When the sentinel follows the latest batch with no
other assistant message in between, each call in that batch whose result is an
exact stop result ends `interrupted` (item status and tool phase) at the
sentinel's timestamp instead of `failed`, and keeps its result text. Every
other result keeps Claude's own outcome and has no Stop timestamp. For example,
a parallel command that exited 1 while its sibling still ran stays `failed`.
Successful results stay `completed`, and a call without a result is
interrupted as before. Stop results stay `failed` when they belong to an
earlier batch, or when the sentinel is the plain streaming one or comes from a
subagent's thread.

Permission prompts use the same stop text, so Sedes separates them by who
answered. Sedes' permission callback answers every rejection with its own
denial text, such as `User denied permission.`, and Claude Code writes that
text as the result. A call Sedes denied therefore stays `failed`, even in a
stopped batch. When Stop closes a prompt that is still open, Claude Code
ignores the callback's late answer and writes its stop result, so the call ends
`interrupted`: nobody decided it. One residual reads as interrupted: a
rejection Claude Code makes itself. That can be a prompt rejected in Claude
Code's own terminal UI on the same session, or a subagent's permission prompt
that Claude Code retires as denied after a restart. Such a rejection writes the
same text, denial kind, and sentinel as Stop, live and in the transcript. A
decision recorded by Sedes cannot separate it, because the call never passed
through Sedes' callback.

Live projection publishes a stop result as `failed` before the sentinel
arrives. A published outcome never changes in place, so the handle then
requires a resnapshot (`history_changed`), and reload projects the same item.

Claude Code closes a trailing user or attachment row when it resumes a session.
That row can be the previous attach's startup message, an unanswered prompt, a
tool result, or an interruption sentinel. The closure is a timestamped
assistant row with the `<synthetic>` model and exactly one text block,
`No response requested.`, and no model call is made for it. The projector
matches that exact shape, as Claude Code itself does. It never projects the
closure as an answer, a turn, a usage source, or a fork checkpoint. Most
closures follow a settled turn and answer a hidden startup message, so history
is unchanged; a thread reopened before its first prompt shows no turn.

A closure can instead follow a turn that had not settled, meaning its last
visible row is not a terminal assistant reply. If that turn also has no Sedes
terminal receipt, it ends `interrupted` at the closure's timestamp. It carries
a warning notice keyed to the closure row: "Claude Code exited before this turn
finished and closed it without a response when the conversation resumed." A
dangling Sedes submission therefore reconciles as interrupted, not completed.
A terminal receipt stays authoritative. An unanswered resume task notification
and its later closure remain hidden. Synthetic API-error rows share the model
but carry other text, so they stay ordinary assistant messages. Usage
accounting ignores every `<synthetic>` row, because none records a model
request.

A fresh launch proves that the process that ran any earlier turn is gone, but
Claude Code writes its closure only when it resumes, which can be after the
handle reads history. When the handle starts a query that is not a reattachment
and the newest turn in history is unfinished, it watches that turn. A resumed
Claude reports `running` while it handles the startup message, then `idle`; the
startup message's result names only itself. Once Claude reports idle, or starts
an input of this attachment instead, a watched turn that is still unfinished and
has no terminal receipt gets an `interrupted` receipt. The receipt has the
Sedes-owned reason `process_lost` and no result UUID. The projector adds a
warning notice: "Claude Code stopped before this turn finished. Sedes marked it
interrupted when the conversation reopened." A reattached persistent query is
never watched, because its turn may still be running. Sedes withholds
`CLAUDE_CODE_RESUME_INTERRUPTED_TURN` from every launch, even when the inherited
environment sets it, so Claude Code never re-runs an interrupted turn, tools
included, without a Sedes input; the user decides whether to resend. The
receipt is write-once, so a later closure row or result cannot change the
outcome.

Since Claude Code 2.1.274, Claude can emit intermediate results while draining
background task notifications. Only successful empty zero-turn results carrying native
`task-notification` provenance are classified as those drain receipts, regardless
of optional terminal metadata. Explicit singular or plural user-message
receipt identities must correlate with the pending/current foreground input.
Unrelated receipts neither accept input nor settle the foreground turn, and
acknowledging them cannot prune active persistent replay. Ordinary foreground
zero-turn successes and errors retain terminal semantics.

A result for work Claude starts itself also persists a terminal receipt when
its native provenance confirms a separate notification or external-input turn.
The handle resolves that boundary before writing the receipt; peer output that
extends an earlier Sedes turn cannot replace that turn's outcome. Replayed
result UUIDs are checked within the owning principal and application thread
before they can settle later provider work. Empty notification drains create
no completion receipt, and idle alone cannot retire a provider turn that has
already produced output. This restores completed response controls even when
the live assistant wrappers still carry a null stop reason. Native history
remains the authority for fork checkpoints.

A compaction summary projects as a normalized compaction item whose summary
is the text Claude Code wrote for the model. The item belongs to the turn that
was running when Claude compacted, which is usually the turn whose prompt the
compaction summarized. A compaction before a notification turn's first response
belongs to that turn. A summary with no turn to join, such as the first row of a
fork child, marks its own settled turn. The summary is never a prompt, a user
ordinal, a retry anchor turn, or a fork checkpoint. Usage counters report the
number of compactions. Live, the synthetic user row that follows a
`compact_boundary` frame is that summary. The handle marks it the same way and
places it before the rows the compaction preserved, then requests one
resnapshot, so live and reloaded views agree.

Claude Code streams every other meta row as a synthetic user row too, for
example the `[Image: original WxH, displayed at WxH. …]` dimension note it
writes after a resized image read. Readers drop meta rows, so the live path
drops every synthetic user row that is not the summary following a boundary.
Before this, such a row opened a live-only prompt turn that stayed running and
disappeared on reload.

A foreground result settles the turn that holds its native input identity
(`user_message_uuid(s)`), wherever that turn is, rather than the newest turn.
It ends the run only if no later turn carries an input of its own. A result
without input identity keeps the rules below.

Claude messages project into normalized user, assistant, reasoning, tool,
command, file-read, file-change, web-search, MCP, collaboration, status,
interaction, notice, and usage items. Exact durable `Bash`, `Read`, `Write`,
`Edit`, `NotebookEdit`, `WebSearch`, `mcp__*`, and `Agent` or legacy `Task`
shapes select the common semantic renderers. `WebFetch`, unknown tools, and
malformed or incomplete known shapes remain bounded generic tools. Titles and
prose are never classifiers.

Claude Code marks [user-facing progress updates](https://platform.claude.com/docs/en/build-with-claude/thinking/progress-updates/reference)
with `thinking_display: "updates"` on SDK block starts and completed assistant
wrappers. Native JSONL uses `thinkingDisplay: "updates"`. The reader carries
that exact optional marker through the worker and persistent sidecar. In
this mode a thinking block becomes an assistant message at the first
nonblank text. Empty blocks consume a native block index but no visible
position. Other modes and unmarked thinking stay reasoning. Progress notes
use the ordinary tool-group progress rules and never count as final text.
Replay can replace a stream or a completed message only with matching
display evidence. This interpretation is private to Claude. Pi SDK, native
Pi, Codex, Grok, OpenCode and Antigravity keep their own message rules.

Tool results settle the same stable item, including failure and interruption.
Live and reopened projection converge on the provider's durable tool-call
identity.

A built-in `Read` whose `file_path` extension is `png`, `jpg`, `jpeg`, `gif`,
or `webp`, compared case-insensitively, projects as a `viewed_image` item
instead of a file read. This is Claude Code's own test for answering a read
with the image itself. The item carries only the path's final component as
`fileName`, keeps the tool call's item identity, is `streaming` while the read
runs, and is registered and counted like any tool call. Its result is never
copied onto it:

- An `is_error` result fails it with a Sedes-written error
  (`claude_viewed_image_read_failed`, "Claude could not read this image."), because
  Claude's error text names absolute paths.
- A Stop result settles it as other tools do, without that error. A read
  still without a result when its turn ends is `interrupted`, even when the
  turn failed: the read never completed.
- A text result, or an image block that is not the result's only image, not a
  base64 source, not of a supported media type, or beyond the 16 MiB output
  ceiling, completes it with no image.
- A result with exactly one such image block completes it, and that exact
  provider input appears as a separate `image` item (origin `viewed`, capture
  `provider_input`, the same `fileName`) at the read's source order plus one.
  Claude items use even slots, and the odd slot after a read is otherwise
  unused. The image is inserted after its own read, so parallel reads in one
  assistant message pair correctly whatever order their results arrive in.

The image item's identity is derived from the read's item identity, which
hashes the native session, message, block, and kind. The publication key is
`claude-viewed-image:` plus that identity. A fork or import is a new native
session, so it gets new keys and publishes its own copy from its copied
transcript. The bytes are in-band: no Files read and no viewed-image capture
service is involved.

Images are added only after a snapshot window, page, or located turn is
selected, and only directly after their own read, so trimming an oversized
turn can never keep an image without its read. Selection counts a fixed
2 KiB for each completed image read, published or not. A window therefore
never moves, and a page never passes the transfer limit, when an image is
published. Publication never changes a history cursor, because the
projection fingerprint excludes images. An image read takes a turn slot when
its result arrives, if the turn still has room, and keeps it: later
transcript items count the slot, so a shown image never gives way, and a
turn that fills fails as `history_too_large` as a turn without images does.
A read whose result finds the turn full completes without its image.

The synchronous projector never decodes. For the selected reads only, it
asks the handle's publication record for a retained association and trusts
one it finds; a read without one is reported pending. Async callers publish
those through `publishImage` after a strict base64 decode, then project
again:

- The first snapshot, `history()`, `locateTurn()`, and `read()` wait for at
  most their four newest pending images for at most two seconds, as a Codex
  page capture does. The rest, including one still running at the deadline,
  publish in the background two at a time. In the live window they appear
  as ordinary item updates; elsewhere they appear on the next fetch. A
  driver read keeps its remaining images publishing until the driver
  closes.
- Live, a result for a built-in image read (and no other tool result) is
  first projected on a copy of the window. The images of the reads it
  completes publish within the same budget before the real projection sees
  the row, so the settled read and its image leave in one delta with no
  resnapshot.
- After every message, pending images a retraction or relinked compaction
  brought into the window publish in the background.
- If history drops a located turn while its images publish, `locateTurn()`
  answers `not_found`.

Each handle keeps a publication record. It remembers verified keys, bounded
and least recently used first, so reprojection does not look them up again,
and it does not look up a key it is publishing. It remembers failed keys
against publish retries only: a lookup still finds an image another handle
or read published, and a reopened handle retries. Closing the handle, or
invalidating its projection, stops publication between images and ends
every wait; a store already running completes unobserved.

Only built-in `Read` images are shown. MCP and other tool images, subagent
sidechain reads, and assistant image blocks are not. A read of a staged
attachment is shown like any other read. `providerOutputArtifacts.nativeImage`
stays `false`: it describes generated output, not viewed input.

Claude can emit one completed assistant wrapper per completed content block.
Those wrappers share the Anthropic message ID and can use `stop_reason: null`
while later blocks or tools still follow. Claude Code 2.1.28x instead stamps
every block row with its message's final stop reason, so a thinking or text
row before a tool call carries `tool_use`. History treats a row as a turn's
answer only when its stop reason is neither null nor `tool_use` and it has no
tool call. A turn is complete only when such a row is its newest visible row:
anything after an answer, such as a tool call, its result, or a steer Claude
folded in, means Claude continued, for example after a blocking Stop hook or
a `max_tokens` continuation, whose prompting rows history hides. Sedes
therefore:

- keys partial and durable blocks by that shared message identity;
- assigns each later live segment the next durable turn order;
- treats the wrappers as nonterminal; and
- persists the SDK's single per-turn `result` as the authoritative success,
  failure, or interruption receipt.

The active run stays latched until that result boundary. Stop targets the native
session; observed turn IDs remain projection and reconciliation evidence.
An intermediate SDK `session_state_changed: idle` frame cannot settle an
otherwise in-progress normalized turn. These rules prevent duplicate or
misplaced live text, premature turn footers, and Stop-button flicker between
blocks, including after reload.

Stop admission carries one operation ID and its original 30-second deadline.
The local handle and native owner reserve that operation before effects, bound
withdrawals and interrupt acknowledgement by the remaining budget, and never
resend an uncertain operation. The persistent wire passes a remaining duration;
the owner retains its first local deadline without assuming synchronized host
clocks. A separate bounded journal for each native query incarnation records an
exact native acknowledgement and survives main or carrier replacement. Its
tombstones remain until that query is proved retired; one full journal cannot
exhaust other sessions' Stop capacity. Its read-only disposition operation never
infers acceptance from idle status or disappearance of an old turn. A late
acknowledgement cannot accept an expired Stop receipt.

Persistent Stop and its reconciliation use only an existing authenticated
attachment to the same runtime and native startup identity. They do not open a
carrier, resume a query, or wait for transcript replay. Normal reconnect can
restore that authority. A new native startup identity revokes the old control
lease and publishes a new generation; carrier replacement alone does not.

An acknowledged interrupt does not prove that an unfinished turn ended.
Claude's `idle` observation or silence leaves that turn pending until native
terminal evidence arrives. Sedes no longer synthesizes an interrupted receipt
on a one-second idle grace or a 30-second timeout. A late native terminal event
still settles the actual outcome. Exact `cancelled` lifecycle frames continue
to prove withdrawal of individual unstarted inputs independently of Stop's
acknowledgement. A reattached query's state is not assumed idle until Claude
reports it.

### Input acceptance and turns Claude starts

An ordinary input is accepted, materialized, and running when its
`command_lifecycle` `started` frame arrives; the persistent owner synthesizes the
exact user row at that point. Submit therefore returns at Claude's dequeue, not
at first model output. A `user_message_uuid(s)` stamp remains exact evidence.
Unstamped output, a result without input identity, and a bare `running` state
never accept a pending input. A second ordinary input is refused as not sent
while another still awaits its start, because Claude merges inputs queued
together into one turn.

A steer is accepted the same way, at its own `started` frame, which Claude
emits exactly when it takes the steer: folded into the running turn before
its next model request (usually after a tool call), or dequeued as the start
of the next turn. Stream order places it. The owner of the query's inputs (the
handle for a local query, the persistent owner for a remote one) tracks the
native root of the turn Claude is running: an input that starts a turn sets
it, and any result except a notification-drain receipt clears it.

- A steer started while a root is set joins that turn. Its durable association
  names that root, and its user row is inserted at the current point of the
  live projection, so the steer's item and turn update are published at once.
  The queue then accepts it while the turn still runs.
- A steer started with no root starts the next turn, or takes over a turn
  Claude started itself, and becomes the root.
- Several steers Claude starts together keep their order.

Several steers can be enqueued and unstarted at once. The application still
sends them one at a time: the handle refuses an input that overlaps another
send (`claude_turn_already_active`), and the application's queue sends the
next steer only after the previous one returned from Claude's enqueue. Each
unstarted steer is tracked by its own input identity, both in the handle's
submission map and in the persistent owner's pending inputs, and is accepted
or withdrawn only by its own lifecycle frame. An admitted conversation Steer
can pass unclaimed ordinary queue work and reach Claude after the original turn
settles. It can then start a new turn. Sedes holds that ordinary work until all
in-flight Steers resolve and the conversation settles.

If the handle has no free submission record, it refuses a new Steer before
registering its identity. The persistent owner also checks its input byte and
operation limits before reserving the native input ID. Only those explicit
capacity refusals permit retry under the same identity. A result can keep
retrying with a capped delay while the turn runs. Other server-chosen
Steers may fall back to ordinary Queue. Generic worker errors and lost
replies cannot authorize that transition.

Claude Code writes a folded steer as an answered queued-command attachment at
the fold, which the reader converts to a user row with the steer's own
identity. Reload therefore projects the same turn, position, and item
identities as the live path. The persistent owner retains the synthesized row
with its turn root until the turn's result is acknowledged, so a replacement
main replays the same placement.

The turn's result still names every input it consumed. It is a cross-check
only. When it agrees, nothing more happens. When it contradicts the placement
(it names a steer without that steer's recorded turn root, or omits a steer
Claude started in that turn), Sedes logs `claude_steer_placement_conflict`. It
never rewrites the recorded association or resends anything; history and
reconciliation keep deciding. A stamp still places a steer whose start the
current attachment never saw, in the turn of the stamp's first input.

Claude starts turns itself for background-task notifications and peer
hand-backs. Sedes models such a turn as running from one of two events. The
first is Claude's `running` edge, when no Sedes input awaits its start and
this launch's startup message has settled. Claude reports `running` while it
handles that message and ends it with the message's `completed` lifecycle
frame and a result naming only it, so a fresh persistent launch, whose frames
the owner holds until history is installed, does not start a phantom turn. A
reattached query's startup message belongs to an earlier attachment. The
second is the turn's first unstamped main-thread response. The turn ends at its
result, or at Claude's `idle` if no result came. Stop targets it. Its result
writes no terminal receipt, and an uncorrelated result never receipts or settles
the previous application turn. A contradictory later result for an already
receipted turn keeps the first write-once outcome without failing the
attachment. Output from such a turn cannot claim a queued send; that input
starts after the turn's result, on its own turn. Input the actor resolves to
Steer takes the turn over from the steer's start, and Claude's later reply
stamps and result name the steer.
Claude's own non-idle state blocks automatic retirement and counts as
persistent-host active work. This includes a backgrounded agent's wait, during
which Claude stays `running` after the foreground result with no idle edge.

Provider history starts a task-notification turn at its notification row, which
Claude does not stream. Both live and reloaded projection identify that turn
by its first Anthropic message ID. If a non-ambient `task_notification`
preceded it, the live path opens it with a private in-memory boundary marker,
so partial text streams under the same turn that reload shows. The result's
exact `origin` confirms the choice or corrects it with one resnapshot. Markers
never enter provider history or submission retry anchors.

For automatic recipient delivery the handle tracks same-session, top-level `Agent` tool calls. The matching `task_started` must identify a `local_agent` with `is_backgrounded: true`. This includes agents configured to run in the background through their definition, whose tool arguments can omit `run_in_background`. The handle records the launch turn, tool use and native task/run identities. A successful, nonambient `task_notification` with matching identities makes that run eligible for consumption. Only a successful non-drain result with matching `origin.runId` and a distinct parent turn with a visible final answer qualifies. A second notice can remain pending for its own result whether it arrives during the first reply or before either reply starts. Each separately consumed wake keeps its own turn while the next reply is streaming. An ambiguous batch, unproved run or loss of continuous observation suppresses delivery. The actor checks the launching turn’s routed-input ancestry before sending to the configured recipient. Runtime history grouping by task envelope alone grants no delivery authority.

A later `SendMessage` can target a child by task ID or by the name on its original `Agent` call. It can add input to a running child without another native registration, or resume a completed child with a new run ID. Automatic routing would require the provenance of both the original launch and the subsequent send. The adapter excludes these replies and manual **Notify** remains available on the ended parent turn.

SDK 0.3.287 retains external meta inputs from `peer`, `channel`, `observer`,
`observer-activity`, and `slack-ping`. Their native `is_meta` flag crosses the
private worker history transport; live synthetic inputs carry the same role.
These inputs remain visible inside an unfinished native turn, preserving its
tool results, terminal receipt, and assistant usage ownership. They never add
their UUIDs to Sedes completion correlations or acknowledge pending Steer.
When a terminal receipt already settles that turn, only exact native
`absorbed_mid_turn` bookkeeping allows an external input to remain inside it.
The reader preserves this evidence as the private `sedesAbsorbedMidTurn` flag;
ordinary external rows and queued rows visible only because they trail the
conversation open a separate provider turn after the receipt, including when
the settled turn has no final assistant row. Live projection uses the active
native input root and result order to retain the same distinction. No
transcript/server timestamp comparison decides ownership.
After a native answer, a standalone external input opens its own UUID-derived
provider turn. Live projection keeps it in progress until the native result;
coalesced external UUIDs can identify that result without creating a Sedes
terminal receipt. Live and reloaded turn and item identities agree. Internal
synthetic notes remain hidden. An external input arriving between a compaction
boundary and its summary does not consume the pending summary marker.

Older reads omitted these meta inputs. Revealing one inside an unfinished turn
leaves persisted assistant usage ownership unchanged. Revealing a standalone
input after an answer can move a later assistant message to the newly visible
provider turn. If usage was already captured under the old turn, accounting
keeps that immutable fact there and reports `conflicting_evidence` on the new
turn. It does not add the message's tokens again or mark the session's usage
as conflicting. This is a turn-attribution limitation for previously captured
history; fresh capture uses the newly visible provider turn.
Task-notification origins also retain the SDK's `producer` provenance.

A notification that arrives while a turn runs is read by Claude between tool
calls and folds into that turn. Claude Code records it as a queued-command
attachment, which history reads from SDK 0.3.283 on return as a
task-notification user row marked `isQueuedCommand`. Reload keeps such a row
hidden inside its turn, as the live stream shows it; only an unmarked
notification row starts a turn Claude started.

Two turn identities changed, and existing threads re-identify those turns
once on first read. A task-notification turn was named by its notification
row, which the live stream never carries; it is now named by its first
Anthropic message ID. A summary from a compaction in the middle of a turn
opened a turn of its own; it now joins the turn Claude compacted. The old
identities cannot be kept on reload, because a live turn could never carry
them, so live and reloaded views would disagree. Evidence keyed to an old
identity stays where it is. A terminal receipt for a turn that no longer
exists is stale and ignored, as for any turn missing from history. A fork
lineage record keeps the source turn it named. Message usage stays attributed to the old turn; the new turn
reports it as conflicting evidence instead of counting it again, and session
totals, which come from Claude's cumulative query checkpoints, do not change.

Reviewed retry, rate-limit, and informational events produce bounded notices
without exposing provider payloads.

## Collaboration and authenticated evidence

An exact `Agent` or legacy `Task` call becomes one stable parent-side
collaboration item that advances from spawn through result or terminal status.
Its launch description stays visible after the launch acknowledgement. Exact
top-level native `task_started` evidence records the session, task, and parent
tool identity. A matching terminal `task_updated` or `task_notification` appends
a separate completed, failed, or stopped collaboration item to the parent
turn. Duplicate terminal notifications are idempotent. Child transcripts remain
provider-private, and nested or uncorrelated events cannot create parent rows.

Migration 100 stores bounded lifecycle receipts under server-derived tenant,
principal, application-thread, and native-session authority. SDK history omits
these system notifications, so receipts preserve observed terminal bookends
across reload; they contain no child messages, command output, or live-state
claim. Projection requires the exact parent tool call to remain in native
history. Replaying a receipt cannot complete the main turn again.

When Claude resumes a session whose previous process left background work
unfinished, it ends each such task with a `stopped` or `failed`
`task_notification`, before its initialization frame, and it may relaunch the
task. An in-process worker restart adds `reason: "worker_restart"`; a new
process resuming the session does not. Sedes therefore treats a non-completed
notification in a fresh (not reattached) query for a task that query never
started, or any `worker_restart` notification, as orphaned work. It records the
bookend and shows a warning notice naming the task by its recorded
description, or by its native ID, because the task's result never arrived.
The provider's summary text is not shown.
`claude-resume-orphan-native.test.ts` qualifies this on Claude Code 2.1.287.

`background_tasks_changed` is the authoritative level inventory for live
subagents, Bash commands, and other nonambient work. It maps to the shared
generation-volatile background observation independently of lifecycle rows.
Inventory can clear before a terminal notification arrives; neither event
substitutes for the other. Fresh queries start empty, reattached queries await
their inventory, and query failure invalidates it. Main-turn completion does
not clear it. Persistent hosts retain the latest inventory across terminal
replay pruning and include active background work in retirement and upgrade
checks. A bounded private set of pending task notifications survives an empty
inventory and persistent reattachment. Retirement waits until the notification
has been applied and the receipt persisted, without keeping visible counts
artificially active. Sedes does not expose provider task controls or reconstruct liveness
from receipts or transcript text.

Authenticated Task and context evidence is checked by exact
tenant/principal/thread/operation lookup only for signed candidates encountered
during projection. Sedes does not list every operation snapshot or copy native
history into its database.

## Creation, binding, and model state

The backend supports creation, import, resume or reattach, streaming submit,
interrupt, rename, exact user-message reconciliation, durable desired and
effective model and effort, and scoped durable token accounting. Main-loop turn
usage and cumulative query-pipeline totals remain separate; native round counts
do not establish request cardinality.
Creation reserves an application UUID before crossing the SDK boundary so a
retry or recovery attempt cannot create an untracked replacement.

Query-pipeline totals (`modelUsage` and `total_cost_usd`) are cumulative for
one query. From Claude Code 2.1.277, a resumed or forked query starts from the
totals its transcript saved: the last `cost-state` row for the session, which
Claude Code writes when a process exits or clears. Its first result therefore
already carries earlier turns. A fork child's transcript carries the source's
saved totals, so the child's first query starts from them too. Accounting
counts each query only from where it started
([reported baselines](../usage-accounting.md#reported-baselines)):

- A new launch starts from zero.
- A resumed launch, and a reattached query, opens its series at the first
  result it observes. The startup message is sent with `shouldQuery: false`,
  so its own result makes no model request: one that names only that message,
  succeeded, ran no turns, and reports zero turn usage is an exact start.
- Any other first result is used as an `unknown` start. The query's earlier
  work is left out and marked `unknown_baseline`, not counted twice.
- A reattached query reopens the same series, which keeps the start recorded
  at launch.

Per-turn result `usage` and per-message usage do not continue across queries
and are unaffected.

A session exists natively once its transcript does. The SDK reports metadata
only after a prompt or title, so a thread that was opened but never sent to
holds a transcript with only startup messages and no metadata. Attach resumes
such a session, because Claude Code rejects a fresh launch that reuses the ID.
Reads, fork identity checks, and creation reconciliation treat it as an
existing, empty history. Existence then comes from the runtime's
`session.transcript` presence check. After a deliberate stop, the persistent
host answers that check from its shutdown baseline.

The live model and effort catalog is intersected with installation policy.
Aliases that resolve to the same exact native model produce one option. An
explicit row provides its label, while a matching `default` alias marks it as
the target default. The moving default alias cannot override an explicit row's
effort metadata, and conflicting explicit rows are omitted fail-closed.

Model and effort have separate selectors. The SDK advertises supported
levels without declaring an effort default. New drafts and Saved Agents
retain the initial first-admitted level convention. Switching models keeps
a compatible effort or offers labeled model and effort pairs for explicit
selection. Models without an effort axis remain selectable with a null
effort. `catalog` leaves the provider
catalog unrestricted by Sedes, allowlist matchers admit only matches, and
denylist matchers remove matches while admitting future unmatched values.

Existing disallowed selections remain readable and visible as unavailable.
New provider work is blocked until an admitted model and effort are explicitly
selected. Sedes neither fabricates configured values nor substitutes another
selection. See
[Configuration](../../operator/configuration.md#backend-model-policy).

The desired model, effort, and permission mode are applied as one turn-boundary
selection and frozen into the durable operation snapshot. Observed effective
state can temporarily differ after reconnection or policy change. Delivery
fails closed rather than guessing.

A Saved Agent can capture sparse Claude model, effort, permission-mode, and
Sedes tool-policy overrides. Thread creation resolves them against the current
target catalog and operator ceiling and copies the complete result. No live
link to the Saved Agent remains.

The thread menu's **New with same settings** action likewise captures the
complete desired model, effort, permission mode, and exact Sedes tool policy
from an available source.
It revision-fences and revalidates those values before creating an independent
empty draft with no Claude session or history.
The copy fence uses a thread-owned desired-settings revision, separate from the
overall settings revision used for runtime evidence and UI mutations. Attaching,
reconfirming, or invalidating effective settings does not invalidate a copy.
Desired model, effort, and permission writes (including imported permission
adoption) advance both revisions, so concurrent edits still reject the copy,
even when the desired values are changed back before creation commits.

## Permissions and blocking interactions

Pinned SDK permission callbacks carry `defaultToNo`, `suppressAlwaysAllowRule`,
and bounded `mcpServer` provenance, and Sedes preserves them through the private
worker transport and persistent permission replay. Provenance is descriptive,
not permission authority; invalid provenance labels are omitted at the SDK worker
boundary without dropping permission-safety hints or disconnecting the worker.
A default-to-no request becomes a normalized decision
with Deny first and no primary approval action; keyboard focus starts on Deny.
Suppressing always-allow rules removes the session-grant action and its server-side
authority, so a forged session-grant response fails closed. Allow once remains an
explicit choice. These values belong to the pending thread interaction; they do
not change installation or principal policy.

The browser uses existing normalized action roles. Its no-primary decision path
renders each action once. The cross-backend audit preserves Codex's ordinary
primary decisions and Pi's confirmations; Grok does not advertise provider
blocking interactions. No provider metadata is added to the browser contract.

Claude permissions use the private versioned `claude.permissions@1` feature.
The configured `allowedModes` set governs launch and submission admission. The backend
keeps the SDK permission callback installed in every admitted mode; it does not
rewrite Claude's user, project, local, or command-line permission files.

Every conversation launch passes an explicit allowed `Options.permissionMode`. An
allowed persisted selection wins. Imports without one, and saved selections
the policy no longer allows, use `default` when allowed, otherwise the first
allowed mode in the fixed order `dontAsk`, `acceptEdits`, `auto`. No automatic
selection chooses `bypassPermissions`; without an eligible mode, launch fails
closed. This avoids SDK 0.3.286's changed omission behavior, which would let
native configuration choose the initial mode before Sedes can inspect it.
Initialization still adopts only recognized allowed observations; a disallowed,
unknown, or plan mode blocks new submissions until an allowed selection is
applied. This launch/submission policy is not a global native sandbox or a
guarantee about every autonomous action in a retained query. Explicit
new-thread selections and isolated fork `default` launches are unchanged.

SDK prompts become normalized blocking interactions. Bounded ephemeral session
grants are available only where the SDK permits them. A decision's authority is
limited to the exact operation it describes and never silently crosses into
Sedes environment authority.

Claude permission and Sedes environment decisions are evaluated independently:

- Claude **Allow once** or a Claude session grant does not allow a Sedes
  application tool to cross execution environments.
- A Sedes environment approval authorizes one invocation under the
  thread-wide Sedes rule; it does not broaden Claude's mode or ambient policy.

`bypassPermissions` is admitted only when the operator explicitly allowlists
it, and it can never become a target default. Plan mode is not exposed because
the reset-producing `EnterPlanMode` and `ExitPlanMode` lifecycle has no durable
normalized rebind contract.

The operator-visible modes and their effects are summarized in
[Permissions and security](../../operator/backends/claude.md#permissions-and-security).

## Inputs, images, and skill correlation

Claude accepts ordinary text, immutable context excerpts, structured Task
references, and composer attachments through the common immutable delivery
snapshot. Provider wire projection renders Task metadata and the authenticated
staged-file path manifest as text. It does not inline ordinary file contents;
Claude must explicitly read a staged ordinary file.

For recognized PNG, JPEG, GIF, and WebP images, Sedes reads the exact canonical
bytes through the scope/thread-bound reader. Before enqueueing the input, it
rechecks descriptor equality, size, digest, media signature, dimensions, and
Claude request bounds, then adds ordered SDK base64 image blocks. It never
rereads an execution-environment `agentPath` as a local file. Missing byte
authority, mismatch, unsupported media, or a bound failure rejects the complete
input before it enters the SDK queue.

The SDK catalog has no per-model image-modality discriminator. The reviewed
worker profile therefore advertises image input for every admitted Claude model.
The authenticated staged-path manifest also retains each image as a read-only
file for an explicit filesystem request. Its guidance states that native image
content is already present, so Claude should not invoke a read tool merely to
inspect the same pixels again.

Exact native session and message correlation maps provider history back to the
common `deliveryOperationId`. That restores normalized input parts without
parsing an echoed attachment manifest. Native image echoes correlated to the
authenticated input are suppressed. Unrelated native image blocks keep the
truthful omitted-image presentation. Native image input neither enables
provider-output artifacts nor strengthens attachment fidelity across forks.

Claude initialization mixes model skills with local, terminal, settings, and
session-lifecycle commands. The backend resolves primary-name winners across
the complete bounded catalog before limiting displayed skills: native builtins
win primary-name collisions, and ambiguous equal-precedence rows are omitted.
A skill must be positively classified by the same stream initialization,
through its canonical name or, for a non-builtin row, an unshadowed directory
alias. A builtin alias cannot promote a local command into a skill. Claude reports
renamed skill directories in the stream skill set while the control catalog
uses the renamed canonical name. Terminal commands remain excluded.

Safe aliases become bounded normalized skill search metadata. An alias is
omitted when a primary command or terminal command owns its name, when its
syntax is invalid, or when several catalog rows claim it. The common picker
matches aliases but selects the canonical opaque skill ID and sends the
canonical command name. Direct slash aliases remain rejected; aliases grant
search access, not another command-submission contract. Skill selections and
canonical direct invocations remain ordinary model turns with a scoped
immutable skill-to-native-user-UUID association, restoring badges live and on
reload. Forks copy that association only through a verified UUID remap.

The alias list is bounded to 128 names of at most 160 characters per skill.
The catalog exposes at most 512 skills. Client protocol 132 carries the
optional normalized field; Pi, Codex, Grok, and OpenCode omit it and retain
their existing behavior. Native `builtin` classification stays private and
is preserved by `claude_runtime@5` / `claude_persistent_runtime@9` catalogs.
Stale selections, terminal-only commands, unclassified builtins, malformed
commands, and reset-producing forms fail before provider submission.

## Agent-tool presentation

Eligible Claude queries receive Sedes tools with exact thread-scoped context
in Progressive or Individual mode, on the CLI or Native surface. The CLI
surface installs the generated `sedes` CLI in the query environment:
Progressive uses bounded catalog discovery and generic invocation; Individual
uses live help and named typed commands. The Native surface adds a per-query
`sedes` MCP server; see
[Native MCP presentation](../agent-tools.md#native-mcp-presentation). The same per-thread exact-ID policy and
invocation-time authority checks used by other backends apply. Claude does not
implement Pi's shared `set_tool_access` action. Claude's permission mode
decides whether Claude runs a `sedes` command or `mcp__sedes__*` tool; Sedes's
own policy and access boundary then apply independently of that mode.

The worker protocol carries the Native entry as a closed `agentToolMcp` field
that is exclusive with the CLI query environment. The Agent SDK passes MCP
servers to the CLI as a `--mcp-config` argument, so the entry names the
reference as `${SEDES_AGENT_TOOL_SOURCE_CAPABILITY}` and the query environment
carries the value, which Claude expands when it starts the server. The user's
MCP servers from setting sources still load. Local workers use the
local HTTP endpoint. Remote Linux/macOS queries use the private sidecar Unix
socket relay
when `agent_tools_cli` is independently enabled and admitted. Its calls require
a current authorized main-server connection; disconnected calls are not queued
for later execution. For a remote Native query, the sidecar admits the MCP
entry only when it names the sidecar's own `sedes` binary and live ingress. A missing built
CLI disables only the agent-tool presentation, not ordinary Claude
conversation capabilities, and never falls back to another mode or surface. The injected encrypted
thread source reference survives a Sedes restart, while every invocation still
requires the exact current active Claude query and policy. For a service-owned
remote query, the sidecar validates the injected CLI endpoint and PATH before
launch. The resident process keeps its original tool setup. When main
reconnects, the sidecar matches the application thread binding, native runtime
and session, workspace path and permission callback contract. The same worker
can deliver pending permission requests while a replacement tool route is still
preparing. A newly prepared route applies to the next native query.

Principal Tool clients are separate generic management-HTTP callers, not a
Claude presentation mode. They are never injected into the Claude query
environment. Claude worker-environment construction removes ambient
`SEDES_AGENT_TOOL_CLIENT_TOKEN` and `SEDES_AGENT_TOOL_CLI_MODE` values before
installing the thread source reference and server-resolved mode hint. That hint
does not authorize tools; discovery and invocation reload current grants.

Admitted client-driven create, send, and fork operations retain exact client
provenance. Destination model work remains governed by the destination
thread's Claude execution settings and Sedes tool policy.

## Fork lineage

An idle Claude thread can fork from an exact successfully completed ordinary
turn. Sedes reserves the child first, resumes the selected provider prefix, and
records native lineage without sending a synthetic follow-up prompt.

The generic thread **Fork** action resolves the newest completed turn while the
source is idle and records `completed_turn_inclusive`. Interrupted and failed
turns are not completed, so they are never selected. If the newest completed
turn carries a `forkUnavailableReason`, the fork fails with that reason; it
never falls back to an older turn. If the newest completed turn in Claude's
history is not the one the actor resolved and records, the fork fails
retryably with `claude_fork_latest_turn_changed`. Transcript and agent-tool forks continue to
select an exact completed turn. Claude does not advertise
`latest_provider_snapshot`.

The projector marks a completed turn unforkable, with a user-facing reason, when
it has no fork checkpoint: it ended without a final answer (for example on a
tool result or an attachment-ended structured output), it precedes the latest
compaction, or it is only a compaction summary. The reason travels as
`forkUnavailableReason` on the backend and normalized turn, and the fork button
and the fork service both honor it. A turn Claude is still running carries no
reason, even when history already reads it as answered, and a change to the
reason alone, such as after an automatic compaction, republishes the turn. File-history and attachment fidelity
across a native fork are not guaranteed. Historical authenticated boundary
carriers remain hidden when older sessions are read. Skill correlation crosses
the fork only through the verified native UUID remap described above.

### Background work and the fork gate

A fork copies native history only. Background agents and commands keep running
in the source, and the child would be told they never finished. Branching is
therefore unavailable, with an actionable reason, while the handle's background
activity is unknown or non-empty, while a background result is still being
recorded, or while Claude reports a session state other than `idle`. The
capability revision includes the blocker, so the fork button updates as soon as
background work settles.

A historical boundary may still name background tasks that never reported a
terminal notification before the checkpoint. When Claude resumes that prefix,
it appends a transcript-only `<task-notification>` row for each such task,
telling the model it did not finish. Sedes allows the fork, records those row
UUIDs as child evidence, and shows one warning notice in the child: the work was
not carried into the fork, and its results, if any, are in the source thread.
The notification rows themselves are not projected as provider turn boundaries.

### Launch

The fork is one locked-down, one-shot Claude Code launch:
`resume` the source at the exact retained leaf with `forkSession` into the
reserved child UUID. The launch loads no setting sources, disables all hooks,
uses a strict empty MCP configuration and no tools, and runs in `default`
permission mode with a callback that denies and interrupts every tool request.
It never sets `CLAUDE_CODE_RESUME_SOURCE_ALIVE`. The query sends only Sedes'
`shouldQuery: false` startup message, so Claude writes the copied prefix, any
unfinished-task notifications, and its startup row without a model request.
Any assistant or stream event means Claude began a turn anyway: the launch is
closed at once and fails with `claude_fork_launch_started_turn`, and with no
tools, hooks, or MCP servers the turn cannot act meanwhile. The launch confirms
the child's frozen model and the `default` permission mode, applies the frozen
effort, then closes and waits for proven process cleanup. The child's own
permission mode is applied later by its first ordinary query.

Launch failures are classified before they reach the fork service:

- `claude_fork_launch_refused*`: no Claude Code process started (unsupported
  version, missing login, unavailable runtime, or the persistent host's
  32-session capacity). Nothing was created.
- settings or effort mismatch, a started turn, or another failure after launch
  with proven cleanup: Sedes checks whether the child transcript exists and,
  if so, verifies it as below before failing. Deterministic failures are
  marked non-restartable, so the UI does not offer to start the same fork again.
- `claude_fork_launch_cleanup_unproven` or a failure without a classification:
  the outcome is unknown and the fork stays in recovery.

On a persistent runtime, the `fork` command runs the launch inside the host
with an empty admitted environment and never registers the child as an
attachable session. `open` rejects fork launches, and reads of a child are
refused while its launch is still running. The child is attached later like any
other session.

### Verification and child evidence

The child's history must start with an exact content copy of the retained
prefix, compared by a content fingerprint that ignores per-session row UUIDs.
After the prefix, only two kinds of rows are accepted, each by exact shape:
a task notification for a task the prefix launched and never saw finish, and
Claude's `<synthetic>` "No response requested." row. At most 256 rows may
follow the prefix. Anything else fails with `claude_fork_history_mismatch`,
whose diagnostic names the expected and found counts and the first differing
source and child UUIDs. A mismatched child is never adopted. When the mismatch
is found on a retry, the message says an earlier attempt already created the
child.

On adoption, Sedes records provider-private child evidence in
`claude_fork_children`: the fork operation, the positional map from child to
source turns in `claude_fork_inherited_turns`, and the omitted-task rows in
`claude_fork_omitted_tasks`. The child's usage projection inherits the source
turns' usage by that map, and terminal receipts for inherited turns are copied.
A task receipt is copied only when its terminal evidence is inside the prefix:
a task notification naming it, or the ordinary result of a launch that did not
ask to run in the background. Tasks Claude reported unfinished are never
carried. Replaying the same evidence is idempotent; different evidence for the
same child fails with `claude_fork_child_evidence_conflict`.

Claude Code resumes a compacted conversation only from its latest compaction.
`--resume-session-at` a row before it fails with "No message found", as
verified by the current 2.1.287 native suite. Only turns whose checkpoint follows the latest compaction
summary are forkable. The child holds the boundary, the summary, the preserved
rows, and later rows up to the checkpoint, with the source's row UUIDs.
Checkpoint prefixes are therefore counted, digested, and verified from the
latest summary before the checkpoint. If the source compacts again after the
checkpoint, a child an earlier attempt already created still verifies and is
adopted, but a new launch fails with `claude_fork_checkpoint_changed`, because
Claude Code can no longer resume at that row. Branching fidelity keeps `compaction: true`, because the child
resumes the same compacted context, and states in a limitation that earlier
turns are not copied or forkable.

## Manual compaction

Claude implements the normalized thread `compact` action through a dedicated
backend-private runtime operation. Its configuration, capability, receipt,
history effect, and controls belong to the requesting principal's thread.
The action requires a bound conversation, a complete desired model/effort/permission
tuple admitted by installation policy, an idle foreground, no pending input,
and no other compaction in progress. The shared mutation gateway applies its
normal scope, thread revision, capability, and durable receipt checks. Direct
backend invocation repeats the provider admission checks.

At this idle boundary, the handle applies any pending desired settings through
the same native controls as Submit. It confirms the complete tuple before
dispatching `/compact`; an unavailable, disallowed, or unconfirmed axis prevents
the native compaction request.

The SDK session sends one UUID-stamped native `/compact` command, with optional
instructions. It owns that command separately from ordinary Submit and Steer;
neither the command text nor local command output creates a visible human
turn. Completion correlates the exact command lifecycle. A compacted outcome
requires Claude's manual boundary and actual synthetic summary as well as
terminal command evidence. The summary uses the existing normalized compaction
projection, retaining earlier turns and invalidating context and fork evidence.
Native history remains the authority after reload.

A completed command without a boundary can report that there is nothing to
compact. Sedes completes that action with a neutral notice and leaves the
transcript and compaction count unchanged. Failure or cancellation rejects the
action only on exact native evidence. A lost reply or runtime authority keeps
the operation uncertain; recovery consults its retained receipt and never
resends a command whose outcome cannot be proven. Persistent sidecars carry
the same command, result, and scoped receipt behavior. This operation requires
the current `claude_runtime@5` / `claude_persistent_runtime@9` capability majors;
the shared sidecar wire protocol is 18.

Full accounting receipts are limited to 256 per native query and persistent
session journal, including earlier query incarnations under the same authority.
The persistent host also reserves an aggregate 64 MiB receipt budget before
dispatch. No-spend rejections use bounded identity tombstones. The application
does not acknowledge receipt release to the native owner: accepted and
spend-bearing evidence therefore remains until the owner's journal ends, and
capacity refusal is intentional. Dropping accounting evidence merely because
one consumer captured it could lose spend during another recovery attempt.

Composer `/compact` remains rejected by the command classifier. Manual
compaction is exposed only through the normalized action, preserving its
durable operation identity. Automatic compaction remains Claude's own decision
and uses the same summary projection without a manual-action receipt.

## Recovery and unsupported mutations

Provider history is the durable transcript authority. After restart or
generation replacement, Sedes rebuilds its bounded whole-turn projection and
reconciles exact native user messages with durable delivery operations. The
application UUID reserved before creation, immutable operation snapshots,
provider-private bindings, authoritative terminal result, and exact message
correlation prevent recovery from inventing replacement sessions or duplicate
turns.

Anchor-based non-acceptance comes only from a tip-correct read. The handle's
retry anchor covers history that starts from a baseline read through the true
tip, and reconciliation reads the same way. A prompt persisted before a later startup
message is therefore found and accepted instead of hidden behind a parallel
dead end and resent.

On a remote runtime, an ordinary submission can reconcile as `failed_unknown`.
This happens when the persistent owner reports that its session ended and the
tip-correct history shows no acceptance: no turn in the whole history
correlates the input and no row carries its identity. Tracking is then
terminal, and consumption is unknown. Reconciliation searches every turn,
not just the latest snapshot window, so an input accepted before later turns
still reconciles as accepted. When the user reconciles the queue, or on recovery at
startup, the shared queue fails that head with a "Claude may have received
this; review the conversation" diagnostic. The user then dismisses it, deletes
it, or restores it to the draft for an explicit resend; later queued input
waits for that choice. Nothing is resent automatically.

Persistent send admission returns a typed positive acceptance or a bounded
pre-native refusal (busy, closed, or retention capacity). Main awaits that
response within the submission acknowledgment deadline. A known busy refusal
keeps the attachment alive, marks the foreground active, and uses the shared
queue's bounded invalid-state handling. Missing, malformed, or post-admission
failure responses remain uncertain; they never prove the prompt was not sent.

A persistent query's failure code survives event acknowledgment and is included
in every attachment. Main drains retained output, then fails hydration and
closes its handle with eviction, so the host retires the failed query once its
output is acknowledged; reopening the thread then starts a fresh query. Main
must not infer query liveness from an unfinished transcript or recreate a
native query while the failed one is still resident. Thread reset detaches the presentation; it does not
replace the remote owner. Use the confirmed backend Stop/Restart flow to review
and abandon unresolved outcomes when necessary. Ordinary reattachment never
replays an uncertain input or discards unknown background work.

An operator's forced stop ends every session with a failure event, which is
how an attached main learns its query is gone. A session with live work (a
running turn, including one Claude started, a pending input or permission, or
background activity) ends with `claude_persistent_operator_stopped`. A session
whose work had settled ends with `claude_persistent_operator_stopped_settled`
after its retained output, so an unacknowledged result remains its outcome
rather than reading as interrupted. The abandonment evidence records each
session's `liveWork`, background counts, and failure codes. An unforced stop proceeds only after the
owner reports no work, but Claude can start work itself while the stop reads
history. If any session has live work when the worker closes, the stop records
before- and after-shutdown evidence marked `startedAfterConfirmation`, as a
forced stop would.

Force reset answers every pending Claude permission or question it abandons
with a provider-side cancel, which Claude receives as a denial, and waits up to
10 seconds for those answers before it replaces the runtime. A remote query
therefore does not stay blocked on a prompt no client can answer. The
backend-neutral rule is in
[Blocking interactions](../blocking-interactions.md#force-reset-cancellation).

A fork failure is definite when it proves no child exists (a refused launch) or
that the child is unusable (a history mismatch, a settings or effort mismatch,
or a launch that started a turn). An explicit recovery then aborts the
reservation, and deterministic failures set `forkRestart: "futile"`, so the UI
does not offer to start the same fork again. An unproven launch cleanup, an
unclassified failure, or a failed read of the child keeps the fork in recovery.
The generic recovery, discard, and discovery rules are in
[Native fork lineage](../native-fork-lineage.md#creation-and-recovery).

Sidecar wire v10 fences older attachment/send response shapes and workers that
cannot carry native steering priority before connecting to a retained runtime. Busy incompatible services require the existing explicit
upgrade flow; they are not silently replaced. During a deliberate shutdown,
reattachment can still drain final receipts without classifying the stopped
query as an unexpected failure or requiring another forced stop.

Claude advertises conversation-targeted Steer using native `priority: "next"`.
Following the backend-neutral
[Stop rule](../backend-integration-contract-rules.md#interactions-input-and-interruption),
Stop also withdraws every input Sedes sent that Claude has not started:

- Before the interrupt, whichever side owns the query's inputs sends Claude
  Code's `cancel_async_message` for each Sedes input it holds that Claude has
  not started. A local query lives exactly as long as its handle, so the
  handle withdraws its own inputs. A remote query's persistent owner outlives
  main's attachments, so it withdraws every such input it holds when it
  handles the `interrupt` command, including a steer an earlier main
  attachment sent that the replacement never saw; main sends no withdrawal of
  its own. The pinned SDK 0.3.319 implements the request as
  `Query.cancelAsyncMessage`, although its declaration omits the method. It
  crosses the worker protocol as `query.cancel_input`. Then the owner sends
  the plain interrupt. A failed request proves nothing and does not block
  Stop.
- Claude removes a queued input, or marks one already dequeued for the next
  turn so that turn drops it, and closes it with a `cancelled` lifecycle
  frame. It leaves an input it is folding into the running turn, or has
  started, alone. Only that frame, arriving before any `started` for the same
  input, proves a withdrawal. Claude's boolean answer and the interrupt's
  `still_queued` receipt are never used as evidence, and nothing is inferred
  from an input's absence.
- Claude's own queued work, such as a finished background task's
  notification, is not withdrawn and can still start a turn after Stop, which
  Sedes shows as a turn Claude started. The interrupt's `cancel_queued` option
  would also drop those notifications before the model sees them, so Sedes
  does not use it.
- The handle forgets the withdrawn input as awaiting its start, fails an
  ordinary send as `claude_submission_withdrawn`, and refuses a replay of that
  identity, which Claude would skip as a duplicate. The persistent owner stops
  holding it as pending or active work and reports submission disposition
  `cancelled`, also after the query ends or retires.
- Reconciliation reports it `not_accepted` without retry permission and with a
  not-sent diagnostic, unless tip-correct history holds a row with its
  identity or a consumption stamp names it. Only then is its durable steer
  record dropped. A withdrawal reported during the send or on reconciliation
  leaves the entry marked not sent. Sedes never resends it automatically.
  The user can restore a composer input. A withdrawn agent report blocks
  later inputs until the user dismisses it or retries it as a new entry at
  the end of the queue. A restart before reconciliation
  loses a local handle's evidence; the steer then ends as `failed_unknown`,
  like any lost local tracking.
- A steer Claude already started (folded into the turn, or dequeued as its own)
  belongs to the stopped turn: the interrupted result stamps it, although
  Claude ends it `cancelled`.

`tests/real-claude/claude-steer-native.test.ts` pins both cases on 2.1.287,
as well as two steers Claude folds at one tool boundary, three steers
unconfirmed at once in one turn, and Stop withdrawing several unstarted steers.

Steer needs 2.1.274 or newer, below the 2.1.287 runtime minimum. Testing
2.1.241 showed that it can consume guidance but omits the second input’s
consumption UUID, which cannot establish safe delivery tracking. Older
runtimes fail the common admission guard; there is no separate compatibility
path or version-specific Steer capability.
The target contains no turn ID. Reconciliation keeps an enqueued Steer in
`pending_materialization` while its local observer is live after a successful
send or the persistent owner reports the exact Steer as `submitted`. The
owner records a refusal before enqueue as `cancelled` so a reconnecting
controller can also see that the Steer never started. A local observer
alone cannot prove admission after a lost send reply. Claude's own
`started` lifecycle frame or a consumption stamp proves the Steer started.
Stream order then associates it with the actual
receiving turn, as described under
[Input acceptance](#input-acceptance-and-turns-claude-starts). This can be the
current turn or the next one if current work has completed. Transport loss
cannot justify replay or an invented receiving turn. Existing assistant output
cannot confirm a newly enqueued steer. Queue remains application-owned
next-turn work. Native `now` interruption semantics are not exposed by this
feature.

Terminal-only, unclassified, reset-producing, and plan-mode commands fail
before submission. Active-source forks, latest-provider-snapshot forks,
managed terminals, provider-output image artifacts, and shared Pi tool-access
mutation are absent from capabilities and fail closed at the backend boundary.
The operator-facing limit list is maintained in
[Current limits](../../operator/backends/claude.md#current-limits).

For shared creation, queue, recovery, fork, and authority rules, return to
[Architecture](../architecture.md). For safe runtime diagnosis, use
[Debug diagnostics](../../developer/diagnostics.md).

## Verification contract

Claude backend changes must preserve the exact SDK/profile boundary and audit
every compiled backend disposition required by the
[backend integration rules](../backend-integration-contract-rules.md).
Verification should cover the changed contract at the narrowest layer and its
normalized integration surface:

- `tests/unit/claude-release-guard.test.ts` and
  `tests/unit/claude-sdk-probe.test.ts` cover runtime, subscription, and
  initialization admission;
- `tests/unit/claude-conversation-handle.test.ts` and
  `tests/unit/claude-conversation-driver.test.ts` cover session lifecycle,
  exact terminal receipts, capabilities, interactions, history, and recovery.
  This includes live compaction against its reload, compacted fork prefixes,
  `process_lost` on fresh launches and never on reattachment, the Stop
  bound, dropped live meta rows, and image reads live against reload with
  their publication and failure paths. `tests/unit/claude-history-projector.test.ts`
  covers image-read recognition, pairing, pending reads, and the item cap, and
  `tests/unit/claude-viewed-images.test.ts` covers strict decoding, scoped
  associations, and the per-handle publication record;
- `tests/unit/claude-native-transcript.test.ts` compares the transcript reader
  with the pinned SDK over synthetic native fixtures. The fixtures cover
  startup-message tips, parallel dead ends and tool results linked only by
  provenance, rewinds, sidechains, queued commands of every mode, completed
  local commands, compaction, and partial lines, plus the one tip the SDK
  still misreads: a system notice attached to an old row. Revalidate this
  parity whenever the SDK release changes, together with a read-only
  comparison over real transcripts (see the SDK evidence below). For compacted transcripts the SDK's read must be the
  exact suffix of Sedes' read. The automatic-compaction fixtures follow Claude
  Code 2.1.28x rows: a mid-turn compaction with relinked kept rows, one with a
  segment but no listed rows, several compactions, a resume after compaction,
  a process that died right after compacting, a fork child that starts at the
  summary, and a compaction before a notification turn's first response. Its
  resume-shape fixtures also project the Claude Code behaviours Sedes depends
  on: startup messages with and without `queueTranscriptOnly`, one closure per
  later resume, closures after a dangling startup message, prompt, tool
  result, or interruption, and resume task-notification wording variants;
- `tests/unit/claude-native-images.test.ts`, skill/command tests, and
  agent-tool environment tests cover input projection and optional surfaces;
- persistent-runtime tests cover exact-session attachment, event replay,
  permissions, stale controllers, cleanup, and disconnect without resubmit;
- `claude-run-state-native.test.ts` qualifies the lifecycle and session-state
  frames described under runtime ownership against the actual executable and a
  loopback Messages fixture, including turns Claude starts itself;
- `claude-resume-orphan-native.test.ts` kills a query while its background
  command runs, resumes the session against a loopback Messages fixture, and
  checks the notification that ends the orphaned task;
- `claude-compaction-native.test.ts` makes the actual executable compact
  automatically against the loopback fixture, at a turn's start (keeping the
  new prompt) and mid-turn. It qualifies the live boundary, the synthetic
  summary frame, and the result's input identity. It also checks that Sedes
  reads the written transcript with the SDK's read as its suffix;
- `claude-process-loss-native.test.ts` kills the executable with SIGKILL while
  a tool runs, then resumes as Sedes does. It qualifies the unfinished turn in
  history and the `running`, startup-result, and `idle` frames that the
  lost-process rule relies on;
- `claude-stopped-tool-batch-native.test.ts` stops a tool batch of the actual
  executable against a loopback Messages fixture. A parallel command that failed
  on its own and a call Sedes' callback denied stay `failed`. The call Stop
  aborted, or whose permission prompt Stop closed, is `interrupted`. The live
  stream and the transcript project the same items;
- `claude-usage-continuation-native.test.ts` drives Sedes' session, fork
  launch, and usage accounting against the actual executable and a loopback
  Messages fixture. It qualifies that a resumed query's and a fork child's
  startup results carry the saved totals, and that session totals count each
  request once;
- `claude-background-activity-native.test.ts` runs the pinned SDK and actual
  Claude executable against an isolated loopback Messages fixture. Its finite
  gated Bash and Agent jobs prove the foreground result precedes background
  completion and qualify inventory/start/notification identity and ordering;
- persistence, Saved Agent, automation, fork-lineage, and wrong-scope tests
  must change with their corresponding authority contract; and
- `tests/real-claude/` is an opt-in, capacity-consuming gate for its narrow
  reviewed streaming/persistence/usage/reopen profile. Its native-history
  case reproduces a startup-message tip over parallel tool calls with exact
  pre-approved `sleep`/`echo` Bash invocations, and reopens a thread before
  and after its first reply without a phantom turn. Its persistent-runtime
  case uses real worker stdio over local framed sockets; it does not verify a
  remote SSH or outbound host or provide blanket evidence for images, tools, permissions,
  skills, or subagents.

Use the standard typecheck, unit, build, and E2E sequence for backend-facing
changes. The authorization and safety guidance for the real suite remains in
the [operator guide](../../operator/backends/claude.md#opt-in-live-verification).

Release-specific native qualification and the distinction between native and
synthetic evidence are recorded in the [SDK 0.3.319 evidence](../../../protocol/claude-agent-sdk/0.3.319/README.md).
