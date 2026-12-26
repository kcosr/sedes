# Antigravity backend internals

Antigravity action persistence advertises application-owned rename separately
from its ACP capabilities (which still omit native rename). Migration 165 adds
a scoped `local_title_override` marker; local rename commits it with the title,
thread revision, inventory generation and operation receipt. Discovery honors
the marker without changing native state or model settings. Existing threads
retain native title refresh until explicitly renamed in Sedes.

The implementation is private to `src/server/backends/antigravity`. The browser
uses normalized backend contracts and the Antigravity brand, never ACP methods,
native database paths, protobuf records, or session identifiers.

## Ownership

Installation configuration selects executable/runtime compatibility. Principal
configuration selects the backend, connection, environment, model policy, and
defaults. A thread owns its desired model, reasoning, mode, permission policy and opaque binding.
Native credentials, provider configuration, and transcript files belong to the
execution host. Bindings and submission signatures include tenant, principal,
backend, connection, execution environment, native namespace, workspace and
session identity. No browser-selected scope supplies authority.

Native namespaces identify the execution host and configured native store.
Two independent backend instances cannot claim the same native namespace.
Startup and execution environment overrides have explicit precedence; secrets
are resolved where the provider runs.

The native ownership claim reserves the entire execution environment for one
enabled Antigravity backend, regardless of configured profile path. Multiple
targets of that backend share the owner. This prevents default/explicit/symlink
profile aliases from bypassing duplicate-owner checks without filesystem I/O
during preparation. The signed binding namespace separately includes the
configured profile, so changing native stores cannot make an old binding valid
against a different profile. Distinct execution environments remain separate
execution authorities.

The versioned `antigravity.mode@1` feature saves exact next-turn native mode
preferences through principal-scoped, revision-checked application receipts.
Its closed actions expose only qualified values advertised in ACP's native
mode selector; submission rechecks that exact live selector before applying the
preference. Clearing the preference leaves the current native mode unchanged.
The feature deliberately reports desired state only, with no inferred effective
permission classification. Other backends do not advertise this feature.

The runtime shares mode evidence across its targets. A completed catalog
probe or a loaded session supplies 60 seconds of preflight evidence. Reusing
cached models does not refresh the mode observation, and a probe that started
before a newer observation cannot overwrite it. The first input checks this
evidence before consuming the draft and again before native creation. The
attached session validates every requested selector and value before dispatch.
The final check catches a later setter resetting an earlier choice.
Missing selectors, unavailable values and explicit setter rejections identify
the requested setting and end automatic retries. Mode changes remain
revision-checked on idle threads with undispatched input. Dispatching or
uncertain work still blocks the change.

The provider assigns the session before the first prompt. Sedes can prove
non-dispatch from a typed setting or prompt preparation failure, or a retained
`not_sent` receipt for that exact operation during reconciliation. It then
finishes binding the session and returns the composer input as **Not sent**. The
original delivery never receives an acceptance record. An uncertain setter
must still settle before Sedes can apply another setting or dispatch the prompt.
An absent operation, empty history or a diagnostic string alone cannot
establish non-dispatch.

The `antigravity.permissions@1` feature saves the thread's permission launch
override using the same scoped settings revision. When creating a thread,
Sedes copies the selected connection's `defaults.skipToolPermissions` into
the thread settings once. An absent or false value selects native permissions.
Saved Agents and settings copies use the destination connection's policy.
They cannot carry a permission override from a different thread or connection.
Imports retain native permissions. Later connection changes never rewrite
thread settings. Creation and attachment pass the thread choice to the authorized
execution host. Each ACP session reports its launch choice, and a
retained process with a different choice cannot accept new input. Fresh flagged
attachments require readable, settled native history before loading a session.
Catalog and connection probes use native permissions.

Bound changes retire the existing session under the application maintenance
fence before committing the new setting. Open thread streams receive a new
runtime snapshot and the composer waits for the committed revision. Threads
with no viewer reattach on demand. Disabling a saved override is exposed
on a disconnected thread so the application can try to prove that its old
process has stopped. Thread and provider work must settle before the change
commits. Restoring native policy preserves undispatched queued input.
A changed execution-host launch configuration can require a backend restart
before new flagged work. A retained session can still expose output and allow
Stop. The browser displays the saved launch choice. Provider permission
decisions can still depend on native policy.

## Profile quota

The private `antigravity_account_usage@2` capability accepts two scopes.
An attached read requires at least one eligible handle and generation, and can
use an observation ID to check membership without fetching another sample.
Only an explicit profile probe can launch the isolated `/usage` command with
no attached session. It reads the configured host profile, never a thread's
environment overrides. Its result lists only matching handles, possibly none.
A profile-only sample stays out of the application snapshot until the host
verifies an attachment. Profile evidence is private and cannot identify a
signed-in account.

A temporary remote probe borrows a normal runtime lease, validates the
configured host and current grant, and releases the lease after the bounded
exchange. It neither starts ACP nor replaces an existing recovery attachment.
Controller detach and host shutdown cancel the probe. See
[account quota](../../operator/backends/antigravity.md#account-quota).

## Transport and recovery

The reviewed shared ACP v1 binding owns framing, SDK validation and request
settlement. Antigravity owns negotiation and native interpretation. The same
host implementation runs locally and within the persistent SSH/outbound
sidecar. Remote adapters borrow exact runtime/owner generations and retain
operation outcomes and pending interactions independently of carrier lifetime.
A lease from a different service incarnation proves the bound runtime retired
with its predecessor. The remote port then releases its own handles locally,
and a disconnected handle stops polling for the retained owner. Background
activity confirmed idle before the disconnect becomes known-idle again unless
history read while disconnected revealed background work; anything else stays
unknown. Once replacement is proven, release needs no carrier. The handle vouches for provider-replacement
retirement only without receipts, permissions, requests or setters in flight.

Explicit environment Stop, Restart and Upgrade disconnect the carrier before
actor cleanup. Management records each module's bound host and incarnation
before shutdown. Verified replacement or fresh proof of service absence under
the stop fence retires that exact binding, including a predecessor of the
service targeted by a later retry. A missing provider on a live service or
a failed command supplies no such proof.

An explicit scoped retry shares any close in progress and retries
the original release without replaying receipt or archive processing. If the
service is unchanged, release uses the original runtime and handle IDs over
an existing carrier. A stopped host retains its bounded set of released IDs,
including ordinary releases whose replies were lost. A missing runtime,
unknown handle or transport failure cannot stand in for that evidence.
The local host checks its own release records. Neither path settles a pending
provider result by inference.

The saved policy allows one Antigravity instance per execution environment. The
host registry independently reserves that native namespace. An ordinary lookup
preserves the resident configuration. A new host must match the installed
instance generation and launch digest. Adding a named target to the incumbent
takes effect on the current connection after the sidecar confirms the policy.

When a saved host had multiple enabled instances before policy migration, each
disabled candidate retains its original host and backend identity. Remote
recovery looks up those exact IDs through the authenticated sidecar, including
after the configuration is deleted. A local administrator can confirm retirement
of each unclaimed local candidate after checking its previous native processes.
This action requires a fresh impact token for that candidate and host. Its
receipt and the retirement proof commit in one transaction. A positively
identified incumbent retains ownership until its retirement is proved.

Each ACP opener records the tool endpoint used when it launched. The remote
adapter compares this opaque stamp to the current scoped route before preparing
tool instructions. After a tool withdrawal and regrant, active ACP sessions
continue and tool access requires a newly admitted native opener.

Creation uses provider-assigned identity and never blind-replays an uncertain
create. Submission evidence authenticates exact input bytes and normalized
presentation against the complete scoped binding. Identical text is not an
idempotency key. Uncertainty remains unresolved until exact evidence exists.

An acknowledged event is not an acknowledged permission response. Attachments
carry the live pending-permission inventory independently of event replay.
Each request keeps its host-assigned opening timestamp across projection
replacement and retained reconnect. An exact pending permission also supplies
active foreground authority on a cold attachment, allowing application
composition to show the approval state without requiring a fresh text chunk.
It does not make an already completed foreground turn active.
A bound session can replay a permission before ACP `session/load` returns.
Sedes exposes that decision for the exact session during loading and keeps
ordinary submissions and settings changes fenced until load completes. The
finished load supplies its authoritative settings. If the load fails, reconnect
can drain the closed generation's events. After confirming peer cleanup, a
subsequent attach reloads the same native session and retains the outcomes of
prior requests, including an uncertain Stop. The host keeps its prior activity
inventory until the new generation reads history.

Attachments and observation pages carry the IDs of pending native prompts. A pending prompt holds
Send across non-daemon background work even after the foreground turn settles.
A late failure notice can enrich the timeline without completing the turn again.
Acknowledged mutation outcomes remain readable while the host is retained,
without keeping it busy solely for an already-applied receipt.

Native permission decisions opt into a lifetime-cancellable human wait rather
than the shared ACP binding's ordinary 30-second reverse-request deadline.
Authorization and response writes remain finite, reverse-request inventory is
bounded, and session authority is checked again before publishing a decision.
Taking longer to decide does not itself close the provider or its background
work. Stop, request cancellation, and owned shutdown still cancel pending waits.

## Native history

`native-projection.json` is the reviewed field projection of protobuf
descriptors embedded in official `agy` 1.5.18. Its descriptor provenance is
recorded separately from runtime version admission; runtime compatibility is not
an executable digest allowlist. The decoder bounds bytes, nesting, fields and
integers and rejects changed wire types for known fields.

Verify a qualification artifact with `agy --version`, then run
`node scripts/antigravity/check-native-projection.mjs /absolute/path/to/agy`.
This checks projected fields and complete descriptor hashes, including protobuf
edition metadata, without executing the provider. The explicit
`--refresh-provenance` option updates descriptor provenance only after reviewing
the selected artifact; it never expands the reviewed field projection.

The SQLite reader validates native `trajectory_meta.cascade_id` against the
session, exact workspace metadata against the binding, and file ownership and
path before reading a consistent read-only snapshot. `trajectory_id` and
`root_conversation_id` are not aliases for the current session ID. Unsupported
native formats fail closed. A history read never uses `session/load` or launches
a provider to reconstruct a transcript.

The portable sidecar uses Node's built-in SQLite reader, with a read-only
connection and an explicit read transaction. Its source-ownership audit admits
`node:sqlite` only from this provider-private reader. Application repositories,
other database importers, and native SQLite addons remain forbidden in the
sidecar bundle.

Each scoped backend host owns a bounded native-history reader worker. Retained
read-only SQLite connections compare
[`PRAGMA data_version`](https://www.sqlite.org/pragma.html#pragma_data_version)
on the same connection; file identity and scope are checked before reuse.
Referenced child databases are checked independently, including previously
unreadable children. A parent database staying unchanged is not proof that its
descendants stayed unchanged. Cached reads retain the same aggregate evidence
budgets and fail-closed rules as cold reads. The worker owns SQLite acquisition,
protobuf decoding, hashing, and native validation; runtime retirement releases
its retained state and host shutdown closes it.
Caller cancellation and aggregate budget refusals preserve otherwise valid
caches. Failed passive workers restart only on later reads, with exponential
backoff from 250 ms up to 30 seconds. Explicit reader shutdown remains terminal;
worker replacement never launches or replays provider requests.
Cache hits refresh recency, and forgetting one session fences only that session's
in-flight cache publication. Serialized native size is measured once per changed
snapshot; aggregate accounting shares unchanged objects. Failed worker termination
retains ownership and shutdown can retry without reopening admission. Packaged
runtime verification performs an actual SQLite worker round trip.

History requests may supply the caller's `knownRevision`. Only exact equality
with the freshly checked native snapshot returns `null`; unconditional reads
must return a complete history. The same contract applies locally and over SSH
or outbound sidecars, avoiding unchanged payload transfer. No ACP event or quiet
interval substitutes for a native change check. The handle coalesces ordinary
refreshes to at most one per 250 ms, with fresh reads for initial projection,
submission anchors, recovery, the first post-dispatch check, and completed Stop. Idle polling
continues. One deferred refresh flushes a coalesced final event at the end of
the cooldown even if the next provider observation is still waiting; close or
loss of control authority cancels it. An unchanged native revision skips transcript projection, item
comparison, and successfully completed usage accounting, while transport state,
pending permissions, context usage, and retained operation receipts still
advance. Failed usage ingestion is retried against the retained snapshot.

Native step indices and fixed semantic slots provide stable timeline identities
and item ordering even when an earlier step acquires optional reasoning or text.
Ordering arithmetic rejects values outside the safe integer range. Antigravity writes
incremental output to SQLite during streaming, so live and historical views
share one projection. Prompt completion requires a terminal native planner
response or an exact executor termination receipt. Tool and standalone error diagnostics remain visible
without settling a turn or delivering its completion callback; the planner may
continue after a missing file, invalid range, or failed command. A token-usage
update, quiet interval, completed tool, or empty activity inventory does not prove
turn completion.

The reader also acquires bounded `executor_metadata` rows in the same SQLite
snapshot and includes acquired bytes in the native revision. Executor table
evidence has a separate aggregate allowance of 100,000 rows and 32 MiB across root and
child sessions, with at most 8 MiB per row; it never reduces the 100,000-step,
96 MiB history allowance. If a complete session's receipt set exceeds the
remaining allowance, all of that session's receipts are omitted and a bounded
capacity marker enters the revision. Partial receipt sets cannot prove
termination because an omitted row could contradict them. ID-less protobuf
defaults are hashed but supply no evidence. Malformed acquired records and a
missing executor table are unsupported native formats, not legacy fallbacks.
Only execution ID,
last step index, termination reason, and auto-continue disposition are decoded;
embedded native configuration and telemetry stay unprojected. A durable
`USER_CANCELED` executor receipt can finish a turn as interrupted, and an
`ERROR` receipt can finish it as failed, without a final assistant response when
it matches that turn's exact execution and last native step, all steps in that execution are terminal, and no auto-continue or conflicting
receipt exists. The final execution governs a multi-execution turn; trailing
native inputs proven unstarted do not advance the executed head. The same proof
settles background continuations and retires retained ACP tools only when no
newer activity invalidates it. A failed or cancelled tool step alone is
insufficient. Capability 7 of `antigravity_runtime` carries the diagnostic
classification, the `failed` child state and the child ID from a qualified
system failure notice (`failedSubagentSessionId`). Remote peers negotiate this
capability before opening a runtime.

Executor termination reasons have explicit dispositions. The same exact
identity, frontier, terminal-step and no-auto-continue checks apply to every
supported receipt:

| Native reason | Receipt-only disposition |
| --- | --- |
| `ERROR` (1) | Failed |
| `USER_CANCELED` (2) | Interrupted |
| `MAX_INVOCATIONS` (3), `MAX_FORCED_INVOCATIONS` (6), `MAX_TOKEN_BUDGET_EXCEEDED` (11) | Failed; the executor exhausted its limit |
| `NO_TOOL_CALL` (4) | Require a terminal planner response. A `CLEARED` planner at the exact receipt frontier, with no stop reason or tool calls, is interrupted. |
| `EARLY_CONTINUE` (7), `CHAINED` (12) | No receipt-only outcome; execution may continue |
| `TERMINAL_STEP_TYPE` (8), `TERMINAL_CUSTOM_HOOK` (9), `INJECTED_RESPONSE` (10) | Intentionally unsupported as receipt-only outcomes; the enum does not establish success, failure, or cancellation |
| `UNSPECIFIED` (0), reserved 5, or unrecognized values | No terminal proof |

Unsupported receipts leave incomplete turns reconciling and children unknown
unless a separate supported terminal response proves the outcome. Error text
never fills that evidence gap. A failed executor uses its standalone/planner
error diagnostic when present at the executed head. A completed, execution-ID-free
system error-message step without a tool call is a display notice. Both foreground
and child history skip these notices when locating the executed head. If an exact
`ERROR` receipt has no displayable error at its executed head, the first trailing
notice with error text supplies the failure message. If neither source supplies
text, Sedes displays a generic failure.

Sedes qualifies the `failed` child state for a single child execution with
one exact `ERROR` receipt at its final executed step and no attempted
`send_message`. Its terminal planner evidence, if any, must agree. Children
with multiple executions, attempted sends, invocation or token limit receipts,
or only a terminal planner response retain the ordinary callback expectation.
A cancelled tool tail likewise requires exact executor proof to establish child
cancellation. An unproven tool tail keeps the child unknown and blocks
quiescence. Embedded subtrajectories use
their own `Trajectory.executor_metadatas` (field 9), verified against the same
qualified native descriptor. Their bytes are already bounded and hashed inside
the enclosing step; the decoder's shared byte, field-count, and depth limits
apply to the complete embedded evidence, with no partial receipt set accepted.
Nested descendants retain their own activity and proof requirements. An
enclosing cancelled tool alone never establishes nested completion.
Ordinary terminal responses must have no outstanding tool calls;
explicit native failure and cancellation responses remain terminal evidence.
The same response rule governs consumption of child/timer wakes and retirement
of retained ACP tool work, so a tool-call response cannot bypass those fences.

A completed schedule task expects a notification unless its outcome is
`cancelled`, or it records `cancelled_early` in `timer` mode with zero
iterations. A notification from that task still counts as pending work from
delivery until its handling settles.

Typed system-message receipts can begin autonomous continuation turns without
an application submission. They never consume a pending user operation merely
because text or timing is similar. Native child linkage and terminal receipts
govern background quiescence. When a child fails without sending its own
completion message, stock CLI 1.5.18 can send the parent a system-authored
subagent error notice. The reader recognizes the qualified message shape,
checks the parent recipient, matches the child name in the title and body,
and extracts the child ID from the body. The wording identifies the notice.
Sedes requires the child's exact `ERROR` receipt and checks the launch and
the later notice against their respective parent executions. Each must have a
qualifying terminal executor receipt or a final planner response with no tool
calls at the settled head of that execution. Normal completion requires a complete
executor inventory with either a matching `NO_TOOL_CALL` receipt or no receipt
for that execution. A missing, unrecognized or
unprocessed notice keeps the expected child message outstanding. After reading
the children, the reader rechecks the parent database and retries once if it
changed. If the parent changes again during the retry, the history remains
readable and the affected child state is unknown. Each delivered child message
still requires evidence that the parent processed it. A successfully
completed child still requires its own completion message.

Conversation-scoped steering uses concurrent ACP prompt requests. A new Steer
requires an active prompt or native foreground work. This handle cannot dispatch
a new Steer after settlement. The host checks the operation ID again after
refreshing native activity, before refusing a new input or reserving it. This
keeps a racing replay bound to its existing result.

Before reservation, a pending permission pauses the Steer. Loading or
cancellation can defer it while the runtime changes state. Confirmed loss of
the foreground target returns the same input to its ordinary queue position.
At the 32-active-prompt limit the adapter authorizes a retry only on a
specific host refusal with proof that nothing was sent. A result can keep
retrying while the turn runs. Other server-chosen Steers may fall back
to Queue. Transport loss, policy denial and retained operation outcomes
do not grant permission to reuse an identity.

If the host directly refuses a Steer before reservation because native
activity is unreadable or inconclusive, the input waits with its original
target. On the next healthy history read that establishes foreground activity
or its absence, the handle signals the exact waiting operation once. An
unchanged revision counts as a fresh read. These signals share the receipt
poll interval. The dispatcher checks the target again before sending.

An admitted Steer can still be consumed in a later turn. A native user
row can be staged without consumption. Sedes requires native execution/start
evidence before publishing it, and carries each signed operation correlation
when several consumed inputs share one response. A later ordinary input owns
its planner response even if a withdrawn Steer was persisted with the same
execution ID. A Steer joining an active turn can share planner evidence
across a background wake until a wake starts a new turn after settlement.
For a Steer that does not join the active turn, or arrives while idle, a
wake with a matching or missing execution ID can claim the next response. The earlier Steer then has no
delivery proof and leaves the staged set. A wake with a different explicit
execution ID preserves staging while the Steer awaits its own planner.
After writing the prompt, Sedes checks history once. The queue tracks the Steer as `dispatched` while its host
owns the pending callback or retains its outcome awaiting native proof. A signed, staged user row advances it to
`pending_materialization` and allows the next Steer through. A consumed row
confirms delivery. The handle observes changes in history, receipts and host
authority and wakes reconciliation for the affected operation. Reattaching to
the retained host also rechecks tracked operations. Elapsed time
alone never changes delivery state or triggers a resend.

For an ordinary prompt with an ambiguous terminal failure, reconciliation
reads native history again after the receipt. Exact consumption wins. A
fresh, quiet inventory without the input ends tracking with an unknown
outcome and lets the user review the message. Automatic checks retain
the receipt for recovery. While the inventory is active or unavailable,
delivery remains uncertain. Sedes never automatically resends an input with an unknown outcome.

Stop fences new admission and
drains its captured prompt set with repeated native cancellation until native
quiescence is proved. Only then can a retained cancelled outcome plus a fresh
native read return an unconsumed input as not sent. Permission rejection can
also cancel queued prompts: the host records their cancellation proof only after
all captured callbacks settle and a fresh native inventory proves quiescence
without intervening work. ACP callback ordering and usage fields never substitute
for that evidence. Force Reset acknowledges only terminal provider receipts whose
application operations were explicitly abandoned in the same tenant, principal,
and thread; it does not discard pending callbacks.
Queued input resets record an explicit scoped abandonment receipt before clearing
dispatch evidence, and First Send uses its creation mutation's reset marker.
Ordinary failures and historical diagnostic-only queue rows do not prove
abandonment. An absent provider operation can be cleared locally only after
explicit application abandonment; loss of carrier authority preserves uncertainty.

Stock `agy` 1.5.14 and 1.5.18 can cancel the original execution after a permission rejection
without replying to a queued concurrent prompt. Live qualification observed an
exact `USER_CANCELED` executor receipt and no queued input row while that prompt
remained pending. The host flags an exact pending operation stranded in this
state. Sedes exposes recovery and keeps Stop available. A withdrawal still
requires affirmative evidence for that operation. Live qualification recovered this case with an explicit
Stop, verifying the queued callback's cancellation receipt and subsequent prompt
admission. The application does not issue a hidden Stop to turn permission
rejection into cancellation of all work.

During stock 1.5.18 qualification, a second concurrent Steer sometimes reached
the provider after Stop had begun. The CLI returned JSON-RPC `-32603`, which
does not establish whether it used that input. Sedes keeps that outcome
uncertain and preserves separate cancellation receipts for the other prompts.
Only JSON-RPC validation failures (`-32700`, `-32600`, `-32601`, `-32602`)
prove rejection of a prompt or Steer. A generic retained rejection also needs
independent delivery evidence before Sedes can resolve it.

Accepted ACP events advance and acknowledge their cursor before passive history
acquisition, so a history-worker failure does not replay them. Reconnect applies
the retained permission inventory under serialization, with sequence and local
response fences preventing a stale attachment from reopening a resolved request.
After an SSH recovery attachment, selected permission options reacquire normal
configuration-checked authority on the same retained runtime. Cancel decisions
remain available through the retained control path.

## Sidebar archive preparation

Archive probes the bound session on the existing execution host. A retained
owner is identified by session, workspace, handle and generation. Sedes pins
that identity durably before claiming the session for maintenance. A clean
session retires directly. Retained output requires a fresh native history
projection, usage capture, application settlement, and exact acknowledgements
for the event cursor and the independent operation receipts. Pending prompts
and permissions block archive. Unreadable history, missing event ranges and
unproved operation results leave the inventory active.

The host preserves each command's kind, fingerprint and configuration origin.
Completed prompt and Steer receipts require signed terminal history and the
durable completion row. Controls require their native and scoped application
dispositions. A known unsent queued prompt retains its ordinary retry policy.
A creation receipt can outlive its ACP peer. Sedes verifies the scoped bound
creation before acknowledging it. Submission configuration requires proof of
the selected native value. Archive claims release even after a failed read or acknowledgement. All
archive calls use existing-only transport and perform no provider commands.

The ordinary observer can settle a pinned cut before attaching or releasing
its native peer. Its terminal callbacks cover only signed inputs identified in
that cut and preserve normal activity, attention, and completion delivery.
An ordinary operation acknowledgement can precede delivery of its journal
event. Archive acknowledges the remaining event without replaying the already
delivered operation. Maintenance acknowledgements retain their replay evidence
until the host confirms the cut. Sedes clears the exact pin only after committing application
facts and confirming the original generation's acknowledgements. An archive
that loses its final retirement reply can therefore recover across a host
restart. The host records receipt origins during a failed-load handoff after
the old event cursor is acknowledged, so a successor can settle those
same operations. Abrupt disappearance before settlement remains inconclusive.

Clean retirement also keeps bounded metadata for a prior generation. A digest
of its normalized history prefix permits replay after later appends. Rewriting
the captured facts invalidates that proof. An exact signed terminal turn and
its durable result settle a lost prompt callback. Definitively rejected controls
use the saved scoped application rejection, including its translated command.
The private `antigravity_runtime` sidecar capability is version 10.

## Cross-backend audit

Antigravity adds a compiled module, scoped persistence migrations, execution
configuration, normalized brand, Saved Agent and automation adapters. Existing
Pi SDK, native Pi, Codex, Claude, Grok and OpenCode retain their native protocols
and capabilities. No other backend parses Antigravity data. Unsupported
Antigravity operations return explicit errors and are absent from capabilities.
The shared recovery selector prioritizes an exact uncertain interaction response
behind an older uncertain Steer for all seven backends, only when no other
non-Steer uncertainty blocks it. Each backend retains its existing response
reconciliation implementation or explicit unsupported result. Shared client Stop
controls honor existing interrupt capabilities; no new backend capability is granted.

The [operator guide](../../operator/backends/antigravity.md) documents current
capabilities and upgrade requirements. Qualification uses fixture ACP peers,
native database fixtures, scoped persistence tests, transport disconnection
tests, and explicitly authorized disposable live conversations. Live tests must
never adopt an existing user session or expose cached authentication material.

Run the authenticated, opt-in stock-runtime suite only with explicit live
authorization. It selects an absolute executable and model and uses the native
authentication profile to create fresh sessions in temporary workspaces. After
proving owned process cleanup, it deletes only the new session records it
verified.

```sh
env -u NODE_ENV SEDES_RUN_LIVE_ANTIGRAVITY=1 \
  SEDES_LIVE_ANTIGRAVITY_EXECUTABLE=/absolute/path/to/agy \
  SEDES_LIVE_ANTIGRAVITY_MODEL=gemini-3.8-flash \
  SEDES_LIVE_ANTIGRAVITY_THINKING_LEVEL=low \
  npm run test:live-antigravity
```

Set `SEDES_LIVE_ANTIGRAVITY_PROFILE_QUOTA=1` to also require a subscription
quota observation for the selected profile and verify that a membership check
reuses it. The quota probe copies the OAuth credential into a private temporary
profile on the execution host and removes that copy during cleanup.
See [account quota](../../operator/backends/antigravity.md#account-quota) for
eligibility and the optional sidecar capability.

Qualify quota changes with the production probe, a stock executable, and a
private disposable source profile containing more than 500 backdated native
conversations. Seed the source profile with a same-host OAuth credential copy
and remove it when qualification ends. Verify the source conversations' hashes
and timestamps stay unchanged and its MCP servers and plugins stay idle.
Confirm that the CLI reports the built-in usage command with zero turns, that
its temporary profile is removed, and that a source profile without a
credential skips dispatch.
Stock 1.5.14 can prune conversations during print startup even when it runs a
built-in command, so the probe uses a separate conversation store.

Set `SEDES_LIVE_ANTIGRAVITY_GEMINI_DIRECTORY` only when the authorized execution
account uses a different absolute native profile directory. The separate
`SEDES_LIVE_ANTIGRAVITY_SSH=1` gate adds an actual loopback OpenSSH server with
new pinned host/client keys and a private temporary account home. It builds the
release sidecar, verifies background work and retained history after SSH loss,
and restores normal admission after controller replacement. This qualifies
the real SSH carrier and persistent service on one host; authentication and
executable availability on another machine remain that machine's responsibility.
The suite never changes the operator's SSH config or known-hosts file.
