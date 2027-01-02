# Backend integration contract rules

This is the normative contributor guide for adding a compiled conversation
backend or changing a contract that reaches one. It applies to each compiled
backend: Pi SDK, Pi, Codex, Claude, Grok, OpenCode v2, and Antigravity.

Sedes owns application identity, policy, durable overlays, and normalized
browser presentation. A provider-private adapter or server-private standardized
binding owns the wire protocol; the backend owns provider conversation
identity, event meaning, and authoritative history interpretation. A change is
complete only when that boundary remains true through configuration, runtime
composition, delivery, recovery, persistence, and presentation.

For the system-level model, see [Architecture](architecture.md). For current
operator-facing topologies, see [Configuration](../operator/configuration.md),
[Pi SDK](../operator/backends/pi.md), [Pi](../operator/backends/pi-native.md),
[Codex](../operator/backends/codex.md), [Claude](../operator/backends/claude.md),
[Grok](../operator/backends/grok.md), [OpenCode](../operator/backends/opencode.md),
and [Antigravity](../operator/backends/antigravity.md).

## Contents

- [Sources of authority](#sources-of-authority)
- [Classify the change first](#classify-the-change-first)
- [Assign ownership and scope](#assign-ownership-and-scope)
- [Preserve backend privacy](#preserve-backend-privacy)
- [Reuse provider infrastructure at the narrowest valid layer](#reuse-provider-infrastructure-at-the-narrowest-valid-layer)
- [Compose one coherent module](#compose-one-coherent-module)
- [Publish compatible runtime drift as an active advisory](#publish-compatible-runtime-drift-as-an-active-advisory)
- [Capabilities are promises](#capabilities-are-promises)
- [Normalize history and live events](#normalize-history-and-live-events)
- [Treat mutations as recoverable operations](#treat-mutations-as-recoverable-operations)
- [Discovery and pagination](#discovery-and-pagination)
- [Interactions, input, and interruption](#interactions-input-and-interruption)
- [Provider output artifacts](#provider-output-artifacts)
- [Creation, binding, and forks](#creation-binding-and-forks)
- [Execution environments and files](#execution-environments-and-files)
- [Agent tools and managed terminals](#agent-tools-and-managed-terminals)
- [Model policy is backend authorization](#model-policy-is-backend-authorization)
- [Configuration and persistence](#configuration-and-persistence)
- [Required cross-backend audit](#required-cross-backend-audit)
- [Verification expectations](#verification-expectations)
- [Review checklist](#review-checklist)
- [Related documentation](#related-documentation)

## Sources of authority

Use current typed contracts and production composition for exact behavior:

- [`src/server/backends/contracts.ts`](../../src/server/backends/contracts.ts) and
  [`src/shared/protocol/backend.ts`](../../src/shared/protocol/backend.ts)
- [`src/server/backends/module.ts`](../../src/server/backends/module.ts), the
  [module catalog](../../src/server/backends/module-catalog.ts), and the
  [compiled catalog](../../src/server/backends/compiled-module-catalog.ts)
- [`src/server/runtime/backend-module-startup.ts`](../../src/server/runtime/backend-module-startup.ts)
  and [production composition](../../src/server/production-application.ts)
- the normalized [conversation](../../src/shared/protocol/conversation.ts),
  [application](../../src/shared/protocol/application.ts), and
  [API](../../src/shared/protocol/api.ts) protocols
- provider implementations under
  [`src/server/backends/pi`](../../src/server/backends/pi),
  [`src/server/backends/codex`](../../src/server/backends/codex),
  [`src/server/backends/claude`](../../src/server/backends/claude),
  [`src/server/backends/grok`](../../src/server/backends/grok), and
  [`src/server/backends/opencode`](../../src/server/backends/opencode)
- the shared [model policy](../../src/server/backends/model-policy.ts),
  [Saved Agent adapter](../../src/server/backends/saved-agent-adapter.ts),
  [automation policy](../../src/server/runtime/automation-execution-policy.ts),
  historical fork-boundary interpretation,
  staged attachment and Task/context contracts, and agent-tool runtime/source
  capability contracts
- conformance, provider, integration, persistence, browser, and migration tests
  under [`tests`](../../tests)

Design plans, milestone records, branch handoffs, test counts, screenshots, and
private supplemental context are not implementation authority. When code and
prose differ, establish the production path and tests, then update the prose.

### Current compiled backends

Antigravity is a compiled ACP backend with a passive native SQLite history reader; see [its integration contract](backends/antigravity.md). Native store identity fields must be verified from the provider schema: root ancestry and trajectory IDs must not be treated as aliases for a session ID. Pending reverse requests require an authoritative attach inventory independent of acknowledged event replay. Foreground readiness, background inventory, and terminal continuation receipts are separate evidence. Apply these invariants when auditing every backend.

If only steering submissions are uncertain, they must not prevent answering a
current provider interaction needed for progress. The scoped application receipt continues to
fence ordinary mutations; only an exact pending interaction may pass that fence,
with its usual response receipt, ownership, and runtime-generation validation.
Interaction controls use their own capability, independent of composer readiness.
If that exact interaction response itself becomes uncertain behind an older
Steer, recovery must reconcile the response first, without bypassing any other
uncertain non-Steer operation or active creation recovery. Stop likewise uses
its advertised control capability independently of message-entry recovery;
authority, connection, archive, and historical-view fences still apply.
Replaying a pending interaction must preserve its original identity metadata,
including its opening timestamp. Item ordering metadata must remain stable when
an earlier item gains another projected content part.
This rule applies to Pi SDK, native Pi, Codex, Claude, Grok, OpenCode, and
Antigravity when their advertised steering and interaction capabilities permit
the combination; it grants neither capability to an unsupported backend.
Antigravity additionally settles canceled foreground turns and child sessions
from its own exact durable executor receipts. Its tool-call responses cannot
prove background continuation completion or retire retained tool work. Other
backends retain their existing native terminal evidence. A tool failure or
standalone error diagnostic is not a whole-turn outcome. Completion observers
and agent callbacks must only receive backend-proven terminal turns; preserve
legitimate empty failures and immutable completion receipts. Antigravity uses
terminal planner responses or exact fatal/canceled executor receipts, including
remote child classifications. A later standalone system diagnostic may supply
the failure message while preserving the execution head used for proof. A
provider-held prompt can still block new submissions after a foreground turn
settles. Reflect that admission state without reopening the turn or duplicating
its completion. Pi SDK, native Pi, Codex, Claude, Grok, and OpenCode retain
their existing provider terminal events and history rules.

Acknowledging accepted provider events must not depend on a subsequent passive
history read succeeding. Reconnect inventories must be applied in serialization
order and fenced against newer events and responses completed during the read.
Application abandonment can release an exact scoped terminal provider receipt,
but cannot establish native non-consumption or discard a pending callback.

Park and Settle during a run belong to the principal's thread inventory.
Use the same normalized foreground turn identity in the header, sidebar and
tool admission across all backends. A pending choice leaves the thread Active
with normal speech. A Steer retains it. New work for another turn, including
fallback to Queue, cancels it. A sequenced terminal event or confirmed history
for that exact turn supplies the outcome. Where terminal success precedes
authoritative idle, wait for idle before applying the move. Failure, interruption
or confirmed owner loss cancels the choice. Check for queued input and open
requests before moving either way. Settle also checks for outstanding work.
Wait for the finishing turn's own result callback to be delivered, then recheck
the target. A requested result still owed by another thread blocks Settle.
Antigravity can retain background work after the foreground ends.

On startup or after losing control, check the saved turn in backend history,
including provider-originated turns without an accepted Sedes submission.
Require the latest turn and check for missed questions on replacement. A
dormant actor cannot vouch for live work. Its recovery snapshot must show
idle, and outstanding or unknown background activity blocks Settle.
A display status alone cannot prove that the turn ended. For a Pi SDK turn
submitted by Sedes, an authenticated root input plus an idle exclusive writer
or confirmed absence of a live writer can establish that the model loop stopped.
Recovery backs off per thread and rechecks when the connection or session owner
changes. Match the decision revision before applying a recovered result.

A newly opened blocking interaction or a newly created nonblocking question
request cancels a pending inventory action or returns its principal’s Parked, Settled, or Snoozed thread to Active. This also
applies when the agent parked its own thread. Apply the change once per request
identity, independently of notification settings or browser presence. Drivers whose
response routing ID can change on reconnect or recur for a new request must
supply a distinct, replay-stable request identity. Replaying
a pending request or hydrating question history must respect a later Park, Settle, or
Snooze. Ordinary assistant text and progress carry no request identity.

Shared speech policy uses normalized item identity and live-progress
provenance. It applies to Codex early and ordinary
progress and to ordinary Pi SDK, Claude, and OpenCode progress. Native Pi,
Grok, and Antigravity do not publish provisional progress speech.

Settled records the principal's explicit completion decision. Across all compiled
backends, accepting a new prompt into that thread returns it to Active. Viewing
history or observing an old turn finish preserves the decision. Only Park
captures a turn for reactivation when that turn ends.

Client protocol 181 uses `parked` in normalized thread inventory and `park` and
`unpark` for inventory actions. All compiled backends use the same
principal-scoped inventory projection and mutations.

Client protocol 180 allows a turn bookmark without a user-prompt preview. A
bookmark for a turn with no durable user message, such as a provider
continuation after background work, must carry an assistant preview instead.
Backends need no change: eligibility follows the normalized turn's items.

Client protocol 179 adds per-effect execution settings and confirmed host
generations to the strict configuration response.

Client protocol 178 introduced a bounded application-owned lookup for explicit
input abandonment at `POST /api/threads/:threadId/abandoned-input-operations`.
It reads exact persisted operation IDs under the authenticated tenant,
principal, and thread; it never queries a provider. Positive evidence includes
Force Reset receipts and exact queue records withdrawn by cancellation,
restoration, or acknowledgement of a failed input (including explicit retry
under a new operation ID). This application presentation evidence does not
broaden native operation abandonment or prove non-consumption.
Omitted IDs, queue absence, and an idle thread
prove nothing about acceptance or consumption. Accepted Steer presentation
remains until its exact user item materializes; abandonment retires stale
presentation without restoring or resending the text. Existing draft rollback
and late-materialization obligations must still complete. Lookups are bounded,
triggered by authoritative projection/receipt changes rather than streaming
chunks, and suspended when the client loses authority or closes the thread.
Pi SDK, native Pi, Codex, Claude, OpenCode, and Antigravity share this application
path without provider-specific changes. Grok intentionally does not advertise
Steer; the lookup grants no new delivery capability.

The Codex 0.180.0 compatibility update is provider-private. Its single generated
profile accepts assistant file environments and standalone tool output metadata
in live and saved items. These fields confer no path or delivery authority.
Thread-scoped Speed discovery filters the catalog without changing authorization.
The profile validates caller turn IDs, item revisions, paginated turn metadata and
current account plan types alongside moderation, MCP registration scope,
completion-token, executor-environment and audio-reference metadata. A replayed
item start after a managed TUI settings readback must preserve streamed text
on both local and remote runtimes. Codex keeps the newer active
turn's residency and control authority when an older turn completes, and records
the older terminal turn in the transcript. This change adds no browser capability.
Pi SDK, native Pi, Claude, Grok, OpenCode, and Antigravity preserve their own
integration and turn lifecycle contracts.
Runtime admission requires the native provider-specific catalog selector; catalog
validation retains each thread's saved native provider instead of substituting the
daemon default. Thread presentation supplies the server-derived binding to catalog
reads and fences retained catalogs by binding identity. Codex resolves the native
provider from that binding; Pi SDK, Pi, Claude, Grok and OpenCode retain their
existing catalog semantics and do not reinterpret Codex provider selectors.
Native sections remain informational metadata. Required
human command approval remains unsupported and fails closed. Cold resume
restores the thread model and effort after checking policy and the live catalog,
alongside saved security settings;
retained live sessions and first imports preserve native observation authority.
No browser capability follows from a new native field. Pi SDK, Pi, Claude,
Grok, and OpenCode retain their existing parsers, capabilities, and state
authority. Native Codex sections, archive restoration, and idle unloading do
not change application-owned inventory or its scope.

The production catalog contains exactly seven backend modules. This table is a
navigation and audit baseline, not a substitute for the capability document
of a configured target.

| Backend | Private implementation                                           | Maintainer contract                    | Operator guide                           |
| ------- | ---------------------------------------------------------------- | -------------------------------------- | ---------------------------------------- |
| Pi SDK | [`src/server/backends/pi`](../../src/server/backends/pi) | [Pi SDK internals](backends/pi.md) | [Pi SDK](../operator/backends/pi.md) |
| Pi | [`src/server/backends/pi/native`](../../src/server/backends/pi/native) | [Native Pi internals](backends/pi-native.md) | [Pi](../operator/backends/pi-native.md) |
| Codex   | [`src/server/backends/codex`](../../src/server/backends/codex)   | [Codex internals](backends/codex.md)   | [Codex](../operator/backends/codex.md)   |
| Claude  | [`src/server/backends/claude`](../../src/server/backends/claude) | [Claude internals](backends/claude.md) | [Claude](../operator/backends/claude.md) |
| Grok    | [`src/server/backends/grok`](../../src/server/backends/grok)     | [Grok internals](backends/grok.md)     | [Grok](../operator/backends/grok.md)     |
| OpenCode | [`src/server/backends/opencode`](../../src/server/backends/opencode) | [OpenCode internals](backends/opencode.md) | [OpenCode](../operator/backends/opencode.md) |
| Antigravity | [`src/server/backends/antigravity`](../../src/server/backends/antigravity) | [Antigravity internals](backends/antigravity.md) | [Antigravity](../operator/backends/antigravity.md) |

Every backend-facing change must give all seven an explicit implemented or
intentionally unsupported disposition.

Account-quota observation is a required explicit runtime contribution. Codex, Claude,
and Antigravity implement native readers. Pi SDK, Pi, Grok, and OpenCode
contribute the unsupported source. A model-scoped quota window can supply an
opaque key. Each backend owns the mapping between its configured model and
matching quota keys. The client selects the first available match in the
backend's preferred order, using the lowest remaining percentage among its current windows. Observations belong to the authenticated principal's
backend instance and execution environment and enter the existing application
snapshot/event projection. When credentials can vary by thread, publish the
reading together with the application thread IDs verified to use its account.
Keep the identity comparison on the execution host. Reading that projection
never initiates provider work, and quota metadata never authorizes or blocks a
turn. Browser clients
select the exact target's backend/environment pair rather than matching a
provider label or account display name.
Every source exposes idempotent `close()` cancellation. Explicit Stop closes
quota sources before actor shutdown or remote provider effects begin; transport
retirement retains its existing ordering. Unsupported sources close harmlessly.

The [account quota tool](agent-tools.md#account-quota) has a separate
private snapshot and explicit refresh contract. Implement local and remote
prompt-free reads of the configured login without requiring a conversation.
Preserve Stop and Disconnect, share concurrent measurements and release
temporary leases. A backend-only reading on a thread-scoped source has an
empty eligibility list. Keep it out of the application snapshot and never
treat it as verified for a thread. Pi SDK, Pi, Grok and OpenCode explicitly
decline probes. All seven backends can call the tool through their admitted
Sedes tool presentations when granted.

The OpenCode 2.3.0 compatibility cutover is provider-private: use one current
strict SDK/schema profile and its 2.3.0 runtime floor, retaining full native
history acquisition, counters, delivery evidence, images and usage accounting.
Native archived-session metadata does not select Sedes thread state, and native
idle queries do not imply a different acquisition or paging contract. Pi,
Codex, Claude and Grok retain their existing SDK/runtime admission and native
semantics. A persistent host announces compiled provider operations during
discovery. Normal dispatch also needs an installed grant for that instance.
Provider modules check backend-private commands at their actual effect boundary
and preserve exact-instance inspection, acknowledgment and recovery for retained
work. A new named connection can reuse an owned provider. The registered
driver checks its current target generation when admitting work.

An owned provider that launches a replacement worker reads the current backend
and host startup declarations at that launch. The sidecar verifies the installed
instance generation, launch digest and immutable native-store binding. A parked
or exited worker can be replaced on ordinary demand once cleanup is proved and
retained sessions, terminals and unsettled outcomes are accounted for. Verify
both the retired-worker path and the refusal while work is retained.

All sidecar consumers use the current shared wire protocol 18,
retaining negotiated compression from version 15; OpenCode's private runtime
capability is major 6. No browser contract
or client protocol change follows from this private schema update.

Runtime notice retention and dismissal are shared application behavior for all
compiled backends. The principal-scoped thread publication hub
retains only the first notice with each exact tone and display text, discarding
duplicates before stream publication. Dismissal removes the selected occurrence
from process memory and publishes its removal; it does not persist suppression,
acknowledge provider state, or clear turn failure/recovery state. A later matching
notice is a new occurrence. Reconnect checkpoints and event replay must agree
with this current collection, and stale dismissals must not remove a later
occurrence or another projection generation. Provider adapters and sidecars
continue emitting the existing normalized notice contract.

OpenCode v2 implements the same scoped application inventory and binding
publication, ordinary first-Send lifecycle, durable Queue, source preservation,
saved-Agent settings capture, and normalized interaction contracts. It adds
provider-private evidence without extending browser DTOs. Its optional
`onSubmissionObserved` path publishes exact input consumption independently of
history hydration; Pi, Codex, Claude and Grok keep their existing projected-item
correlation paths. The manager fences the callback by the published control and
lifetime and serializes it with authoritative observations. Consumers must not
await actor-dependent publication from that callback. First-Send finalization
requires its exact active operation/source/binding and original attempt phase;
ordinary queue handling requires its exact uncertain head or pending Steer.

Application inventory catch-up is implemented for all compiled backends
through the shared scoped publication boundary. Backend adapters continue to
publish normalized changes; they must not create private inventory projections
or replay policies. The boundary folds validated deltas before fanout and uses
current checkpoints for large reconnect gaps. Ordinary group membership transactions
publish changed assignments and absolute group counts together in commit order.
This shared path covers all compiled backends. Changes to bounded fork selection,
lineage, targets, or group counts outside that transaction require an authoritative
replacement. Bulk structural hints must be admitted
before per-thread runtime waits. Capture-equivalence tests must cover these
facts; matching the client reducer alone cannot prove producer completeness.

The principal-scoped application thread summary carries the durable binding's
`backendSessionId` as an opaque copy-only value, absent before a binding exists.
All compiled backends implement this through the shared scoped binding
projection. Bootstrap and thread-upsert publication must agree, without opening
a provider session or loading history. The browser must not parse this value,
use it as application identity or authority, or fall back to a loaded thread
snapshot for sidebar copying. Test unbound-to-bound publication and wrong-scope
reads whenever changing this projection.

The application thread summary's `nonArchivedWorkpadCount` is also shared by
all compiled backends. It counts principal-owned, non-archived
Workpads scoped directly to the application thread, without opening a provider
session or loading history. Derive it alongside other durable summary counts;
publish affected thread summaries after committed membership changes, including
both ends of a scope move. Content and draft edits do not change membership.
Keep snapshot, incremental publication, and reconnect projections equivalent.

The thread summary's bounded `automations` aggregate is shared by all compiled
backends and reads only application-owned definitions and
runs. Full named definitions and run histories use explicit automation resource
IDs, independently of which threads the browser has loaded. See
[Materialized application projection](application-projection.md#thread-automation-summary).
The automation capability route composes the same `capabilities.automation`
as the thread snapshot without loading the transcript. Versioned agent-tool
contracts must reflect the aggregate and identity-based automation API; do not
synthesize a singleton by choosing one sibling.

Automation delivery bookkeeping for all compiled backends must
observe committed queue receipts independently of runtime acquisition or UI
publication. Reconcile the exact scoped receipt after parking a dispatch and
at authoritative turn settlement, including Stop, to cover acceptance races.
Accepted delivery completes the run; an interrupted turn remains a separate
history outcome. Reconciliation never resubmits input or changes a recurring
definition's enabled/paused state. Isolate and report observer/publication
failures so one failure cannot skip another receipt's bookkeeping.

An actor must replay current authoritative pending interactions to late
subscribers, including the interaction broker. Remove resolved requests and
rebuild the pending view from the handle's replay on projection replacement;
neither resolved requests nor obsolete projection state may be resurrected.
A replacement captures after its predecessor rail is retired, so its replay
omits a request that rail resolved; the actor still forwards such a retired-rail
resolution to the broker, because resolution can only remove a request.
A thread event-stream reader retains its hub subscription after setup and
releases its execution borrow. Viewing a thread prevents idle eviction without
blocking an explicitly confirmed backend Stop. Confirmation revisions track
new provider work, output, and failed cleanup; successful retirement of an idle,
fully acknowledged presentation must not invalidate the confirmation itself.
Explicitly confirmed Stop, Restart, and Upgrade may abandon retained delivery
records after bounded best-effort archival of scoped operation identities and
known dispositions. Archive failure is diagnostic, not a new admission veto.
A sidecar host's evidence carries its resource snapshot's `state` and
`blockers` with its work lists. The archive skips only evidence that positively
reports an idle resource, and an `after_shutdown` record follows its
`before_shutdown` decision, so fence admission before the first record.
Classify each new evidence field in the archive's predicate; until then it is
recorded.
Never turn abandonment into provider success or a claim that a sent mutation
did not execute. Actual owned-process cleanup remains required; external Codex
Stop closes Sedes's client only. Automatic retirement keeps its acknowledgement
and cleanup requirements. Pi's remote workspace operations use these same
explicit lifecycle rules; Grok remains local-only.

The optional backend `stopBeforeConversationCleanup` hook runs only for explicit
Stop/Restart, after the scoped remote control attempt and before actor cleanup.
Codex uses it for direct local connections: external UDS/TCP closes the client
without interrupt, shutdown, unsubscribe, or late approval replies; owned
stdio first attempts a bounded interrupt of cached current-generation active
turns, then closes the owned transport. Sidecar Codex performs these steps on
its owning host instead; its main-side hook only detaches the presentation,
also when the host refuses the command. Native Pi closes its port before actor
cleanup: local closure proves owned-process cleanup, while remote closure
detaches only main's known handles and leaves rejected or uncertain remote Stop
outcomes available for recovery. Pi SDK, Claude, and Grok need no additional
main-side hook; their existing owned runtime cleanup remains authoritative. Disconnect and
ordinary actor eviction do not invoke this hook.

After a refused host command, retire any closed local module once actor and
binding cleanup are proven, preserve the original command failure and remote
presence evidence, and clear its applied configuration fingerprint. Explicit
Connect must be able to create a fresh presentation for the retained runtime
without replaying submitted work. Unproven local cleanup keeps acquisition
fenced; it must not advertise a usable replacement.

A known pre-native send refusal must remain distinguishable from transport loss
or a failure after admission. It must not alone close a live conversation or
classify delivery as uncertain. Persistent owner failure is state, not merely
an acknowledgeable event: later attachments must retain it and cannot advertise
a dead query as usable from transcript activity. Claude implements these rules
in its private persistent send/attachment contracts; Pi, Codex, and Grok retain
their existing delivery and lifecycle contracts and do not consume those
Claude-private wire shapes.

Provider-private replay reclamation must preserve exact unacknowledged delivery
and unresolved operation/permission evidence. A main-process ACK alone is not
proof that a replacement main can reconstruct transient output. Claude's
persistent host compacts fully covered acknowledged streams and retires complete
content only after matching native history; disposable progress frames have an
explicit ACK-time policy. History transfer pages belong to one bounded, expiring
acquisition snapshot with scoped continuation identity and validated progress.
Do not treat an offset as a stable snapshot or repeatedly reconstruct the full
history for each page. These are Claude-private rules: Codex, Pi, and Grok retain
their existing history and delivery contracts, and no browser capability or
protocol changes.

Claude's managed worker must retain one scoped runtime lease across a complete
paged history acquisition, including the gaps between page requests. Bound
abandoned acquisitions by the history snapshot count and idle timeout; release
leases on completion, expiry, generation loss, and explicit shutdown. Invalid
continuations cannot release another reader's lease, and unproven cleanup must
retain the native-directory fence. This applies to local and persistent Claude
workers. Pi SDK, Pi, Codex, Grok, and OpenCode intentionally do not consume
Claude-private history cursors and retain their existing history lifetimes.

OpenCode's resident host uses per-thread evidence journals and a compact native
baseline independent of presentation subscriptions. Input dispatch must retain
its scope before native admission can race the first SSE event. Main commits
operation evidence and its journal cursor atomically before ACK; transaction
failure must restore in-memory proof and publish no callbacks. Carrier loss
does not break native continuity, while native stream loss does. Bounded
retention must preserve unresolved evidence or explicitly fence new work.
Control admission, including the scope acquisition and evidence catch-up needed
by a fresh Stop caller, must not wait behind bulk history. These are private
host contracts; OpenCode uses the same implementation locally and on persistent
SSH/outbound Linux hosts. Disconnect releases main's attachment; external backend
Stop retires only the Sedes host attachment, while owned Stop verifies the
private server group has exited. Preserve existing-only administration and independent control capacity.

Backend runtime control adapters expose `BackendRuntimeControlRejectedError`
only for positively received, known provider refusals, normalized as stale
confirmation, blocked, or cleanup unproven. Keep provider refusal codes private
and preserve the original cause. Live and retained-runtime recovery paths must
classify identically. A positively returned cleanup failure permits a fresh
explicit Stop to retry the same retained owner; it never proves process cleanup
or permits a replacement owner. A transport loss or unrecognized response
remains an unknown outcome and cannot silently reopen control admission.
Native Pi, Codex, Claude, OpenCode, and Antigravity implement this boundary; Pi SDK and Grok have no
remote provider administration contract.

When a pending environment revision outlives its carrier, remote backend
clients may reacquire only an existing daemon in recovery mode. Revalidate
principal/environment scope, operator connection intent, and current transport
availability; fence the exact previously admitted service and provider runtime
incarnations. Never use ensure/start as a fallback for missing retained work.
Recovery can replay known sessions, read their history, acknowledge outcomes,
and answer exact pending requests. It cannot admit new sessions, turns, roots,
or unrelated provider mutations. Ordinary Files, tools, and new backend
acquisitions still reject stale revisions. Pi SDK retains its existing shell
recovery contract and Grok remains local; neither receives backend recovery
launch authority.

Current runtime topology is explicit: Pi SDK runs its model loop on main Sedes
with optional remote workspace operations; native Pi, Codex, Claude, OpenCode,
and Antigravity support
admitted local and persistent-sidecar runtimes (OpenCode on Linux, Antigravity
on Linux/macOS); Grok executes locally only. SSH and
approved outbound connectors use the same admitted sidecar operations:
Pi SDK keeps its model loop and native store on main Sedes; native Pi, Codex,
Claude, OpenCode, and Antigravity execute through the remote sidecar. Remote
Grok admission fails closed for both
transports. Claude requires Node.js 24.18+ and POSIX process-group supervision;
native Windows Claude is unsupported. Windows outbound definitions can retain
disabled Claude bindings, but cannot enable them, and Windows sidecars omit the
Claude runtime capability. Node versions below 24.18 also omit that capability
without disabling independently supported Files, Pi workspace, or Codex operations.
Availability of an outbound environment requires a current paired
connection; cached backend health never grants execution authority while it is
disconnected. Carrier loss must retire attachment authority without changing
operator intent; automatic recovery reports transient transport unavailability
separately from a persisted disabled preference or explicit Disconnect. Native
Pi, Codex, Claude, OpenCode, and Antigravity preserve remote sessions and pending decisions through
that loss; Pi SDK workspace operations become unavailable until connection returns, and Grok
remains local.

Honor a confirmed SSH environment Stop across main restarts in host maintenance,
backend startup, and passive inventory reads. An inconclusive status check must
neither confirm a requested Stop nor undo a previously confirmed one. Continue
observing unconfirmed stops and SSH Disconnect. An offline outbound connector
can be disconnected without revoking the pairing or stopping the host service.

Optional native terminal support is a negotiated runtime fact.
A terminal request may initiate the first lazy handshake; retain the last
verified inventory across idle carrier retirement so opening a terminal can
reconnect. A known absence of PTY support, explicit disconnect, or unavailable
outbound carrier still blocks admission. Every terminal effect checks the
newly acquired session inventory before sending an operation; configuration
grants alone never authorize PTY effects or advertise Codex managed-TUI
support. Missing native PTY support leaves admitted Files operations usable.
Re-evaluate support on each attached runtime generation.

Remote paths use the execution host's declared platform, including native
Windows drive/UNC roots. Never resolve remote absolute paths using the main
server OS, account home, or filesystem. Sidecar relative wire paths remain
slash-separated. The remote host verifies canonical path identity and allowed
roots before filesystem effects. Pi's local native session files preserve the
admitted remote cwd spelling even when the SDK normalizes it using the main
host's path grammar.

Disabled historical remote Claude definitions
retain their IDs and native bindings until explicitly enabled, without a local fallback. Cursor is not
compiled. Visible Pi SDK naming does not rename the internal `pi` kind. Native
Pi is the separate `pi_native` module with `pi_rpc` targets, stable Pi >=1.4.0
admission with an active advisory above the tested-through release, and Linux/macOS local or persistent-sidecar execution. Its native
store, managed companion, and recovery contract are documented in
[Native Pi internals](backends/pi-native.md).
A new compiled module must be added to
this inventory, the production catalog, the required audit, and relevant
operator and developer navigation in the same change.

## Classify the change first

Every backend-facing addition belongs to one of these layers:

| Layer                                        | Use it for                                                                                                       | Required treatment                                                                                                                                                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normalized shared contract                   | A precisely defined Sedes concept with the same meaning for every provider                                       | Add a closed typed shape, define lifecycle and failure semantics, audit every compiled backend, and expose truthful capabilities.                                                                                                |
| Versioned provider feature                   | A bounded, intentionally provider-specific user feature                                                          | Register a `featureId` and schema version, validate state and actions, declare effects and confirmation, add an explicit client renderer, and fail closed on unknown versions.                                                   |
| Server-private transport or protocol binding | Execution-channel framing, assured delivery, correlation, or a published protocol used without backend semantics | Keep it below backend interpretation and outside application/browser contracts; expose a strict facade, closed codecs, release provenance, bounds, and conformance tests. Backend-owned extensions and semantics remain private. |
| Provider-private implementation              | Native protocol, process, transport, identifiers, history interpretation, or credentials                         | Keep it under the provider directory and project only normalized records or a registered feature envelope.                                                                                                                       |

Do not generalize one provider's method names or event shapes merely to make
them appear shared. Do not hide a genuinely shared lifecycle concept in an
untyped provider-feature payload to avoid a cross-backend audit.

Provider feature operations and normalized operations are closed unions. Never
introduce arbitrary action names or unvalidated payloads.

A provider feature that presents immutable metadata on one conversation item
must declare the `conversation_item` presentation slot and register an exact,
bounded item-payload schema and projector. Attach only the shared
`{ ref, payload }` item envelope: do not copy provider-native fields into the
universal item union, reuse mutable thread feature state, or add an item
revision. Every item envelope must match an advertised capability at the same
feature/schema version, and that capability must declare the item slot. Unknown
versions, duplicate envelopes, mismatched slots, invalid provider payloads, and
oversized projections fail closed.

Validate the native item at the provider codec boundary before projecting it,
and use the same projection for authoritative history and live lifecycle
events. Tests must cover native exactness and bounds, history/live equivalence,
registry slot/schema consistency, normalized envelope closure, capability
matching, and each compiled backend's implemented or intentionally unsupported
disposition. Passive item presentation must not enter an interaction broker or
grant authority; any response remains an ordinary user input unless a separate
reviewed operation contract says otherwise.

## Assign ownership and scope

Classify every setting, record, event, side effect, and cache by the narrowest
authoritative scope:

- installation system;
- tenant and principal;
- backend instance and target;
- execution environment;
- workspace;
- Sedes thread; or
- one operation or runtime generation.

The browser never supplies tenant or principal authority. Production currently
derives one local principal on the server, but all repositories, runtime keys,
receipts, queues, caches, and denials must preserve the tenant/principal
boundary.

A configured execution environment, backend instance, target, workspace, and
thread are principal-owned application state. Bootstrap listener, installation
identity, state-directory selection, and protected credential policy remain
installation-owned. Provider-native conversation IDs remain
backend-private. Never let a broader scope become a fallback for missing state
at a narrower scope.

A browser-derived collection may select an explicit bounded set of
principal-owned application objects, but it never becomes scope or eligibility
authority. For example, a visible sidebar stack may submit its exact ordered
application thread IDs for a bulk inventory impact check. The server must
derive tenant/principal scope, load authoritative revisions, Tasks, stashes,
runtime state, and durable blockers, freeze the confirmed targets, and reject
the complete mutation if any target changes or becomes unavailable. Do not
reinterpret a browser collection as every member of a persistent Group,
project, lineage family, or provider-native hierarchy.

Park, unpark, settle, unsettle, archive, and similar inventory operations
remain application-owned when their meaning is identical across providers. Perform
an all-or-nothing principal-scoped database mutation with one replay receipt
and publish only after commit. Bulk settle must apply the same runtime and
durable work checks as the individual Settle action to every affected thread.
External execution-workspace deletion cannot be
included in that atomic boundary; bulk archive keeps those workspaces. This
path is implemented uniformly for all compiled backends through shared
application composition without native identifiers, provider-name branches, or
a fabricated browser capability. Archived threads are not
members of a visible working stack, so stack bulk restore is a separate product
contract rather than an inferred inverse operation.

Provider-history, workspace, or environment unavailability alone is not active
work and must not fabricate a disconnected runtime to block archival. Use
observed runtime activity and durable unresolved-operation evidence for single,
family, and bulk archive admission. A disconnected or reconciling actor can enter
fenced preparation to prove whether its existing owner can retire. This shared rule applies to every backend above.

When an inventory action also completes Tasks, bind confirmation to the full
scoped open-Task set and its revisions, not only the displayed bounded list or
its count. Recheck the reviewed snapshot inside the inventory transaction and
reject changed Tasks before any writes. Completion keeps Task ownership and
publishes every changed Task after commit and on receipt replay. A caller without
a reviewed-impact contract must not synthesize a fresh snapshot to authorize
completion. All compiled backends share this application-level rule.

For a fresh archive, acquire the shared per-thread maintenance fences in a
deterministic order and hold every affected fence through the all-or-nothing
database mutation. Fence both coordinator acquisition and direct actor-manager
acquisition so capture, fork, lifecycle, or other direct borrowers cannot
resurrect a handle during commit. An atomic idle-close race aborts before
commit; an unproven close fails closed rather than allowing competing
ownership. For idle retirement, allow existing direct borrowers (including
snapshot readers and cancelled cold attachments) up to five seconds to release
under the acquisition fence;
an outstanding read alone is not evidence of new provider work. Recheck idle,
background activity, and provider cleanup blockers after draining. A borrower
that remains held at the deadline still blocks retirement. This shared behavior
is implemented for all compiled backends. OpenCode releases only its client
while the resident daemon remains alive; the other native close dispositions
are unchanged. Explicit detach keeps its immediate borrowed-runtime rejection.
Publish only after the commit and fence release. On receipt replay,
retire only targets whose current state remains archived before republishing
the receipted result. Release all generic fences before any
execution-workspace deletion that takes its own retirement fence. Retirement
closes only resident handles, processes, subscriptions, and leases; it never
deletes provider-native durable conversation history. Audit this close
disposition for all compiled backends whenever archive or runtime
ownership changes.

A completed failed retirement keeps ordinary acquisition fenced, but must not
prevent an explicit principal/thread-scoped Stop from reaching its existing
owner. Stop waits for pending maintenance and rechecks shutdown and fence
identity before replacing a failed fence. Release admission only after owned
handle, lease, and binding cleanup is proven; concurrent disposal callers share
the same completion or failure. Never interpret a second no-op `close()` as
proof. A backend may implement `retryCloseAfterStop` to retry release of the
original handle resources without creating a replacement owner. Native Pi
implements it; Pi SDK, Codex, Claude, Grok, and OpenCode intentionally do not,
so failed handle cleanup on those backends remains fenced. This does not
prevent explicit Stop from reaching their host controls.

Native Pi's main-side remote observation and read-only bookkeeping calls drain
already-admitted frames when their caller cancels, with a five-second grace
bound. This avoids closing a healthy shared carrier mid-frame. Cancellation
before admission still sends nothing, mutation cancellation is unchanged, and
a cancelled read never publishes late state or claims a not-sent outcome after
dispatch. Expired drains retain failure and ownership evidence; they do not
prove successful cleanup. Other backends retain their existing transport
cancellation contracts.

A provider's optional `nativeArchive` seam synchronizes its own durable archive
after the application commit, inside the same maintenance fences and before
publication. Recheck current scoped inventory on receipt replay and synchronize
only fenced targets that remain archived. A fresh request for an already
archived thread may repeat synchronization without changing inventory again.
Provider absence, disconnection, or a failed native mutation never rolls back
the local archive. Native state and outcomes remain backend-private. Restore
commits locally under the same fence, attempts native restoration, and releases
the fence before publication can acquire execution. Execution attachment must
independently ensure native restoration; passive history reads must never do so.
Record durable uncertainty before native mutation dispatch using the existing
scoped operation receipts. Conclusive outcomes and proven non-delivery clear
that guard; a timeout after possible dispatch does not. Unresolved native
changes permit local archive/restore and passive history but block execution,
including automatic Goal resume, until explicit existing recovery abandons
them. Never infer safe retry merely from a later active-state read.

Codex implements native inspection, archive, and restoration by its saved binding
and exact workspace. Its native subagent cascade is intentional; Sedes forks
remain separate application threads. Installation policy
`SEDES_CODEX_ARCHIVE_SYNC=false` suppresses future archive mutations, not
inspection or restoration. Pi, Claude, Grok, and OpenCode intentionally omit
this seam and retain local-only archival. Audit these dispositions and both
single/family and bulk entry points whenever synchronization changes.

Discovery must not infer missing history from an active-only native listing
omitting a local archive. Before exhaustive reconciliation, passively inspect
omitted, known, nonarchived bindings for providers with native archival; an
inspection failure makes the scan partial and forbids missing claims. Unknown
native archives remain outside discovery, and inspection never resumes or
restores them.

Archived transcript access is a separate backend contract: `openHistory` returns
an owned `ConversationHistoryReader` supporting a bounded initial snapshot,
older pages, targeted turn lookup, capabilities, usage, cancellation, and close.
The scoped inventory state selects this path for browser snapshots/events,
browser history, and agent-tool message reads. It must not acquire an execution
lease, attach/resume/load an agent, issue source credentials, replay settings,
load executable extensions, acknowledge provider inputs, or mutate native
transcripts. Connecting provider infrastructure to read its store is permitted.
Archived presentation and skill catalogs use durable or cached data; catalog
refresh must not indirectly create an SDK agent or load executable extensions.
An immutable cut or validated native boundary must keep pages and lookups
coherent; reject stale cursors rather than mixing generations. A retryable
reader failure invalidates its retained owner, so the next acquire opens a fresh
cut rather than repeatedly using a dead transport or provider generation.
Caller cancellation alone does not invalidate that owner. Closing a reader
owns no native execution and must not interrupt external work. Restore replaces
the reader and its projection generation before executing again. Open browser
subscribers receive that replacement baseline without a reload, including when
native-restore maintenance has already retired the passive runtime and only
the subscribed event hub remains. Restoring a
dormant thread does not itself attach an agent. The archived source-agent
credential prohibition remains enforced independently of target history
authorization; wrong owner/thread/namespace still fails closed.
Transient history borrowers are not browser viewers. If a subscribed restore
cannot open execution, publish the current inventory with a disconnected
snapshot using cached presentation. Retirement must also release a passive
runtime that completed establishment concurrently with cancellation.

All seven backends implement this split: Claude reads native session messages;
Codex uses detached thread and turn/item reads; Pi SDK parses its exact stored
session into an in-memory tree; native Pi reads bounded JSONL through its
local or sidecar history port without attaching a process; Grok reads persisted session updates without
loading a session; OpenCode captures native messages under a temporary observation
and releases its infrastructure lease; Antigravity reads bounded native SQLite/protobuf snapshots without starting ACP. Pi SDK's locally retained remote session store
also permits reads without its worker or deleted isolated checkout. Pi v1 files
requiring randomized-ID migration are explicitly refused without rewriting them.
Provider unavailability, missing data, unsupported native versions and bounded
capture failures remain truthful read errors, never reasons to start an agent.
Definitive native-history failures do not hide authorized archived inventory:
thread snapshots and status remain available with disconnected conversation
state, while explicit transcript reads retain their safe error. Pi sibling
header probes ignore unrelated unreadable or malformed files; only a parsed
exact ID/workspace collision proves ambiguity, and unrelated appends do not
invalidate the selected transcript's stable capture.
Regression coverage must prove paging, lookup, scope denial, cleanup,
archive/restore generation changes, and absence of execution side effects.

For a bound thread, an archive operation owns its preparation independently of
any browser subscription. Under the retirement fence, the backend's optional
`prepareArchive` probes existing ownership, preserves a scoped record when
it observes an owner or retained obligation, and proves release. An unreachable
provider can be skipped for dormant inventory only if Sedes has no evidence
of an outstanding obligation. A probe failure after observing an owner, an
unconfirmed acknowledgment, or an ambiguous operation keeps the thread
unarchived. An active turn, permission or managed terminal reports busy.
A persistent sidecar can lend a recovery-only view of an otherwise normal
connection. Test archive preparation over both that view and a reconnected
recovery controller. Scope native inspection and subscription release to the
installed backend and target grants. New work still requires normal admission.
Preparation has a 15-second per-target and 45-second aggregate budget. Fenced
cleanup can finish after a timeout, but that request cannot commit later.

An idle, fully loaded application actor carries no archive obligation by itself.
Each positive observation or retained owner record receives a new evidence token.
Archive checks that token when applying a release proof and checks for remaining
records in the inventory transaction. For a permanently lost owner, an explicit
Force reset can discard the previewed recovery record with a warning about
unsaved output. A new observation invalidates the preview. Replaying the reset
receipt leaves later observations intact.

For persistent Claude, Antigravity and native Pi, process retained output on
the exact existing owner. Apply scoped submissions, terminal facts and backend
operation receipts before acknowledging them. Use the same stable operation,
turn and item identities as normal observation. Recovery can make a completion
callback eligible for ordinary delivery. It must not dispatch a prompt, start
a new provider session, or wake the thread. Never acknowledge a message after
its consumer closes without proving that the application committed it.
A definite rejection releases the ordinary operation ID for retry. Sedes
retains the original rejected action, interrupt, or interaction response
under its thread and principal so a later host acknowledgement can be
matched to the command that actually failed.
Recheck the authorized scope, inventory revisions, questions, stashes and task
snapshot before the atomic inventory write. A failed family request can leave
durable recovered output on an earlier member.

Codex checks its existing native thread and releases its subscription when
safe. An inactive, unmaterialized rollout must retain its only in-memory copy.
When several runtime incarnations can claim the same application operation,
ordinary and archive reconciliation must establish a unique receipt owner
before atomically transferring its replay proof. Provider release and receipt
ownership are independently verified.

When a durable-work check depends on a provider release, pass the backend's
opaque evidence only within the current archive fence. Revalidate it with the
durable rows before inventory commit so a late result during family or bulk
preparation can still block Archive. Remote Codex uses this check for an
earlier runtime's reserved Steer after exact, scoped Force reset abandonment.
Preserve replay protection and late results. Never infer non-delivery from
reset, a failed queue entry, or a missing runtime. Pi SDK, native Pi, Claude,
Grok, OpenCode and Antigravity retain their own release and pending-work
rules without this exception.

OpenCode checks unresolved local input before probing the existing service.
The dormant archive exception applies only to inventory.

Tool-policy and presentation changes that rebuild a session require confirmed
release. For provider state that outlives the handle, call
`releaseConversationResidency` with purpose `tool_refresh`. Project and
location removal use ordinary cleanup. Codex must unsubscribe a retained
failed session during cleanup even when it cannot accept new tool settings.
Persistent Claude, Antigravity, OpenCode and native Pi use their existing
release checks for both purposes. Pi SDK, local Claude and Grok release
resources with the handle. With an unchanged CLI surface and mode, access
edits continue to use live admission without retirement.

If policy and preference meet, document precedence explicitly. Installation
policy is a ceiling; principal or thread state may select only admitted values.
Persist the complete selection needed to reproduce behavior rather than
relying on a mutable provider-global default.

## Preserve backend privacy

Provider-specific SDK types, RPC methods, extensions, event payloads, native
identifiers, cursor formats, filesystem layouts, executable paths,
authentication material, and topology stay inside their backend or its
server-private binding adapter. A published standardized protocol may have one
reusable server-private binding when its base semantics are genuinely shared,
but that binding never becomes an application or browser contract.

Skill discovery follows the same topology rule. Prefer the provider's native
remote skill protocol when one exists. A backend without one may consume a
server-private execution-environment capability that returns bounded metadata
and resolves one exact selected body, but provider-private prompt construction
must remain in that backend. Never expose native paths or bodies to the
browser, make the Sedes host read an execution-host path, or silently widen
workspace authority to account-global roots. Account-global roots require an
explicit installation-owned capability and a fixed documented allowlist.

Skill aliases in normalized catalogs are bounded search metadata, not alternate
submission identifiers. Resolve native primary-name, builtin, and terminal
collisions inside the backend before exposing them. Picker selection retains
the canonical opaque skill ID, and backend submission revalidates that exact
skill against its current catalog. A backend that does not qualify native
aliases omits them.

The normalized `/api/threads/:threadId/skills` read requires an explicit
`refresh=true` or `refresh=false` query. Picker open and Retry request a
refresh; selected-skill draft hydration uses an ordinary read. Active-thread
skill-picker reads pass the internal catalog purpose
`skill_picker`. This identifies an explicit user read, not a universal promise
to rebuild a provider runtime. Archived threads continue using only the
retained presentation catalog. A skill refresh must preserve unrelated model
caches, validate the exact owner/workspace and connection generation, coalesce
equivalent concurrent reads, and prevent an older response from replacing the
newer result. Failed explicit reads remain retryable by the picker; a passive
presentation may retain models while reporting unavailable skills.

| Backend | Skill-picker read disposition |
| --- | --- |
| Codex | Uses native `skills/list` with `forceReload: true`; skills and models have separate generation-scoped caches. No direct filesystem discovery or daemon startup. |
| Claude | Retains its native catalog probe, which already obtains skills on each read. |
| OpenCode | Retains its native skill read on each request, independently of the model cache. |
| Pi SDK | Retains its bounded resource-catalog freshness policy. An isolated skill rescan is unsupported; the picker does not force an extra SDK session or executable-extension reload. |
| Pi | Awaits a coalesced fresh native model/command/skill snapshot for the picker. Passive reads retain the last successful snapshot during refresh or failure, with five-second freshness and owner/workspace generation fencing. Arbitrary extension reload is unsupported. |
| Grok | Skills are unsupported and the catalog remains empty. |
| Antigravity | Sedes skill selection is unsupported and the catalog remains empty; native workspace instructions remain provider-owned. |

The shared application and browser may receive only:

- normalized IDs, capabilities, messages, turns, interactions, and errors;
- opaque bounded cursors where a shared contract requires paging; and
- registered provider-feature envelopes with a known version.

The principal configuration administration API is a separate, versioned
management contract. It may expose closed, provider-specific configuration
schemas to registered Settings editors, including executable paths, endpoint
topology, and approved host-scoped credential references. Credential values,
native conversations, provider RPCs, and unvalidated extension payloads remain
excluded. Central server-derived management authorization covers reads, edits,
probes, and lifecycle actions. This exception grants no provider-specific
fields to normalized conversation, application snapshot, or event contracts.

Do not branch in shared client or service code on provider names. Branch on a
normalized capability, a registered feature, or an execution-environment
capability.

Every change to a normalized browser wire shape must advance
`SEDES_CLIENT_PROTOCOL_VERSION`. That version fences cached or packaged
clients through the actionable protocol-mismatch path before they parse a
snapshot with an incompatible schema. A provider-private codec change that
does not alter the browser contract does not advance the client version.

Keep application session metadata and application inventory as non-overlapping
normalized contracts. The HTTP session handshake carries protocol
compatibility, CSRF, and installation capability metadata only. React obtains
inventory through the principal-scoped application SSE stream: cold attach
receives one snapshot, a retained opaque cursor receives a contiguous bounded
suffix, and replay loss or generation change receives one replacement
snapshot. An explicit point-in-time snapshot read for bounded CLI or diagnostic
consumers must not publish into, reset, or otherwise acquire authority over the
application replay hub. A browser cursor is only a resume hint under
server-derived tenant/principal scope. This is shared application composition
for all compiled backends; it adds no backend method, capability, native
identifier, or provider-specific fallback.

Client protocol 196 projects the revisioned per-thread reply view into
application inventory and conversation snapshots. Threads without an override
inherit the principal's default reply view. The preference affects transcript
presentation and is shared by every compiled backend. Provider history,
summary generation, notifications, and voice policy keep their own contracts.

Client protocol 198 adds the packaged GPT-Live call and its Realtime audio
mode. A delegated request tries to claim Submit on an idle thread. If that
attempt finds busy work before admission, the existing recipient admission
path uses the default thread's delivery preference and normalized backend
capabilities to choose Send, Steer, or Queue. A committed request keeps its
admission identity across delivery and recovery. Each call waits for one
operation. It reads the normalized terminal result for that exact operation,
including the turn that consumed a Steer, and stops observing when the call
ends. The ordinary admission capabilities apply to Pi SDK, native Pi, Codex,
Claude, Grok, OpenCode v2, and Antigravity, including Queue on backends without
Steer. Threads require interactive input authority.

Client protocol 199 adds provider standby to the Realtime heartbeat and call
status. The principal's call reservation and connected controls remain in
effect through standby.

Client protocol 200 adds the principal's Realtime speech selection to the
revisioned application preferences contract. The server snapshots it at call
start and assembles the current user text before ordinary input admission.
Both selections use the same normalized delivery capabilities and operation
identity for every compiled backend.

Client protocol 206 makes the Realtime call target explicit. A default-thread
target retains the same input authority, normalized admission, and delivery
capabilities. A GPT call target uses OpenAI-hosted Responses delegation with
the authenticated principal's saved model and web search. It requires no
thread or backend binding. Both targets reserve the same principal-owned
call lease.

Client protocol 207 adds the account's reasoning effort for delegated GPT
call work. The server snapshots it alongside the Responses model at call
reservation. The preference API rejects unsupported model and effort pairs.
Default-thread calls use the existing per-thread agent settings.

Client protocol 215 adds the principal's Realtime speech eagerness to the
same revisioned preferences. Both call targets use the value saved at call
reservation. Reply timing belongs to the Live session. Thread delivery and
transcript selection are unchanged across all compiled backends.

Client protocol 216 adds the principal's Realtime call voice. Both call
targets snapshot it at reservation and set it when creating the Live session.
Voice selection leaves thread delivery unchanged across all compiled backends.

Client protocol 217 adds camera control to opted-in Android Realtime calls.
After the first Share, both reply modes require fresh, unanswered speech
before admitting text to the default thread. The guard preserves the
selected speech grouping. Pi SDK, native Pi, Codex, Claude, Grok, OpenCode
and Antigravity receive the same text-only input through existing Submit,
Steer or Queue capabilities. No camera frames enter a backend contract.

Client protocol 218 adds opt-in Intelligent delegation to the principal's
speech selection. Only the server can apply a proposed message to the
call's bound thread. It checks fresh speech and call eligibility through
admission. Pi SDK, native Pi, Codex, Claude, Grok, OpenCode and Antigravity
use the same normalized text delivery, capability, identity and reply
contracts. The intermediate OpenAI model cannot choose a target, grant
tools, submit media or bypass thread permissions.

Client protocol 219 adds the principal's **Conversational tone** for new
Realtime calls. Only GPT-Live's speaking instructions use the selection.
Pi SDK, native Pi, Codex, Claude, Grok, OpenCode v2 and Antigravity all use
the same existing thread input, tools and result paths. The tone stays out
of thread prompts, Responses backend instructions and relay messages.

Client protocol 226 adds the principal's Realtime call startup choice.
The server snapshots it at reservation. Only GPT-Live receives the greeting
instruction. Starting the session, waking it or sharing the camera cannot
create a thread turn. The speech guard applies from the first Share,
including before wake. Pi SDK, native Pi, Codex, Claude, Grok, OpenCode v2
and Antigravity retain their normal text admission and reply paths.

Client protocol 220 adds principal-owned text highlights. Protocol 221 adds
per-rule bold. Pi SDK, native Pi, Codex, Claude, Grok, OpenCode v2 and Antigravity
share the same completed reply and summary renderer. Apply each matching
rule's color and optional bold weight after question detection,
once streaming and animation finish. Keep this decoration out of message
content, provider contracts, tool output, and quoted text.

Client protocol 224 carries ordered batch members, queue pauses and the
operations for sending a paused queue and requeuing unused reports. The
provider contract remains one ordinary text submission or Steer per
delivery. Pi SDK, native Pi and Codex use their exact turn targets. Claude,
OpenCode and Antigravity use their existing conversation target rules.
Grok supports submission batches only. All seven use the same scoped
delivery snapshot, member attribution and recovery rules.

Client protocol 211 adds an optional Antigravity connection default for
skipping tool permission prompts on newly created threads. Resolve this
policy from the principal's destination connection when creating the thread,
including creation from a Saved Agent or copied settings. Imports use native
permissions. Existing threads keep their own policy and can change it between
turns. The backend-wide permission gate removed in protocol 208 stays absent.
Pi SDK, native Pi, Codex, Claude, Grok and OpenCode reject this connection field.

Client protocol 197 returns `queue_steer_in_progress` for a queued-input Steer
that the backend host still tracks or the provider has staged. The client
shows **Steering** until exact evidence resolves the input. A fresh composer
Steer continues to return `delivery_queued` upon durable admission.

Thread catch-up uses the runtime hub's incrementally maintained normalized
projection, including already expanded older pages. Full snapshot composition
and durable application-state capture must share the retained hub's publication
queue through synchronous publication, including across runtime bindings and
projection generations. An older capture must neither erase newly created
completion attention nor restore acknowledged attention. Capture authoritative
actor state and refresh provider catalogs before entering this queue. Recapture
durable inventory and presentation after admission using only the cached catalog;
do not retain durable state from catalog preparation. This keeps attention
publication and publisher shutdown independent of stalled provider reads.
Retain cache-only actor reads for application updates, and recheck runtime or
binding ownership after asynchronous composition. Detaching a binding must
release both preparation and composition waits. Archived snapshot preparation
skips provider catalog refresh entirely; failed-restore disconnected snapshots
also capture and publish inside this shared queue.
All compiled backends use this shared application boundary;
their native protocols and browser wire shapes are unchanged.

Client protocol 104 supports a
`thread-checkpoint` SSE control frame with that state, its exact transport
watermark, retained runtime notices, and the last actual capability projection
revision and run state. Capture state and watermark synchronously before subscriber-count
callbacks can publish, and install the live listener without an asynchronous
gap. A checkpoint is local to one connection: it does not publish an event,
advance the shared cursor, reset replay, or reload provider history. Replay
small contiguous suffixes; use a current checkpoint when that costs less than
a large suffix, or when the requested cursor cannot be replayed. Cursor hints
never change the route's server-derived tenant/principal/thread authority.

Only newer events follow a checkpoint, and controls become authoritative at
`thread-live`. Replacing a pending SSE queue also resets its flush cursor;
backpressure on a recovery live frame or heartbeat must not skip later events.
Thread transport subscriptions must provide a checkpoint handler rather than
silently retrying a frame their consumer cannot apply.
Replace the retained projection exactly; never union absent
history back into a true replacement. Keep notices bounded, refresh the
question inbox, and preserve the last actual capability revision and run state
so a checkpoint cannot pretend stale capabilities were refreshed. Controls
also wait for capabilities matching the current run state. Bound slow-client
pending events independently of one checkpoint frame. Overflow recovery may
capture another per-client checkpoint, but must not disturb other subscribers
or repeatedly regenerate snapshots for an indefinitely slow client. This
catch-up path is implemented for all compiled backends through shared
normalized stream composition; provider transports and canonical history
ownership remain unchanged.

An auxiliary provider behind a canonical Sedes agent tool is not a
conversation backend merely because it invokes a model. Keep its executable,
arguments, native session IDs, authentication home, and output codec behind a
narrow provider interface. The canonical tool owns provider-neutral input,
output, effects, and trusted caller scope. Runtime availability must fail
closed for discovery and execution while management UI may truthfully retain
a disabled catalog entry. Continuation must bind an exact provider session to
the trusted Sedes caller; never fall back to provider-global “latest” state.

## Reuse provider infrastructure at the narrowest valid layer

Use this dependency direction:

```text
execution-environment channel
  -> assured framed transport
    -> protocol binding
      -> backend semantics
        -> normalized application contract
```

Shared transport owns framing, bounds, generation fencing, write-boundary
classification, closure, and owned-resource cleanup. It does not own method
catalogs, session meaning, capabilities, history, policy, or recovery.

Sidecar compression belongs to that shared transport, after backend messages
are serialized. Preserve decoded-byte frame/queue bounds, stream credit and
sequence accounting, and the distinction between preparation and a carrier
write. Hello commits its exact negotiated mode before the next frame is
decoded; control and settlement traffic stays plain. Compression-only
environment edits must not invalidate execution authority or existing runtimes,
and recovery reads the latest setting. Local Pi sandbox and Claude worker
carriers use the same framing with compression disabled. See
[Sidecar transport](sidecar-transport.md). This does not change any provider's
native protocol or unsupported-topology disposition.

An installation-managed provider worker is a digest-verified, statically
registered artifact, not an arbitrary remote command facility. Local and remote
launchers must run the same worker protocol and provider semantics. The
execution-environment channel owns artifact admission, carrier lifecycle,
framing, generation fencing, and cleanup; the backend owns the worker method
catalog, SDK/CLI release checks, native namespace, session meaning, history,
permission callbacks, and recovery. A target authorizes its provider worker
independently of optional Files or operations-sidecar capabilities. Worker
protocol or build mismatch, carrier loss, and uncertain child cleanup fail
closed without compatibility decoding or local fallback.

Share correlated request machinery only when envelope parsing, remote errors,
cancellation, duplicate handling, and reverse requests are explicit injected
contracts. If reuse requires a provider or protocol mode switch, keep separate
protocol peers over the common transport.

A standardized protocol binding owns only the published base protocol.
Backend-specific extensions, authentication, release profiles, session and
history interpretation, policy, mutation recovery, and normalized capability
projection remain backend-owned.

Sharing a carrier or protocol never creates a generic `BackendKind`, generic
conversation driver, shared process pool, or shared native-session identity.
Backend identity follows the product and its conversation semantics, not its
wire protocol.

A successful protocol handshake or advertised capability proves structural
availability only. Each backend must still prove the exact semantic,
durability, recovery, authority, and concurrency contract before projecting a
normalized capability.

Negotiated capabilities are an authority boundary in both directions. Reject a
known but unadvertised reverse request before dispatch or resource resolution;
recognizing its method or schema does not authorize filesystem, terminal,
permission, elicitation, or other client-side effects.

Prefer pinned official SDKs, generated types, and generated schemas when they
match the exact product surface, protocol dialect, topology, and supported
release. An official high-level SDK targeting a different execution mode is
not an authoritative replacement.

Keep official dependencies and generated artifacts behind a narrow
server-private facade. Sedes retains execution-environment, transport,
credential, lifecycle, pooling, shutdown, delivery-boundary, and recovery
authority unless the dependency is explicitly proved to satisfy each contract.

The operator-selected provider process is a trusted but fallible protocol
participant, not a hostile network peer. Sedes still validates every inbound
response, active notification dependency, reverse request, consumed extension,
and error because TypeScript types do not validate runtime data and provider
bugs or version drift must not acquire authority. Use bounded projection followed
by closed runtime validation and release-specific semantic refinements. Projection
must finish before capability, ordering, authorization, handler, persistence, or
normalized backend code can observe the value. Recapture decoder output as
bounded prototype-free JSON before semantic validation; trusting a generated or
backend extension decoder to return an already safe object is not a valid
boundary. Repository, terminal, tool, web, MCP, and model content transported by
that provider remains non-authoritative data and must be safely encoded.

Size every pre-projection semantic bound against the provider's reviewed wire
representation as well as the normalized data Sedes retains. In particular,
a provider may encode bounded binary or terminal output as a JSON number array;
an encoded frame limit can safely remain the effective resource boundary while
array and node-count limits are high enough to admit every representation that
can fit inside that frame. Do not impose a smaller representation-specific cap
that rejects a known message before its route decoder projects unconsumed output
away. Keep frame bytes, nesting depth, strings, keys, routing, and consumed route
fields independently bounded and fail closed when any of those contracts fail.

Use one shared 128 MiB maximum framed-message capacity for owned NDJSON, ACP,
Codex framing, and WebSocket framing. A deterministic sizing invariant must
prove that the maximum legal normalized request—including base64 expansion,
worst-case text escaping, attachment descriptors, authenticated metadata, and
JSON structure—fits without constructing that request in every test. Do not
add backend-specific smaller frame or string overrides. Expose effective
carrier capacity to protocol peers, and reject a binding limit that exceeds
its carrier.

Direct input admits up to 262,144 UTF-8 text bytes independently of JSON
escaping; its HTTP envelope is bounded at 2 MiB. First-send creation storage,
bound-thread queues, and immutable delivery snapshots must preserve that exact
text, including whitespace and multibyte characters. This uses the existing
shared `MAXIMUM_THREAD_INPUT_BYTES` 256 KiB input budget. Chat draft save,
first Send, Queue, Steer, stash, restore, and native voice use the same raw
UTF-8 text bound; text and materialized context must also fit that aggregate
budget. Attachment-file, individual excerpt/note, message, turn, session, and
64 KiB TUI limits remain independent. Backend fixtures must cover native delivery,
history or durable reconciliation, and exact replay at this boundary for every
enabled backend, including supported steering. Once admission creates a receipt,
provider refusal or uncertain delivery remains owned by server recovery and does
not authorize the recording client to submit a fresh copy.

Queue restoration uses the same text bound as admission, without a smaller
composer-only budget or an intrinsic text-size restoration-unavailable field.
Keep normal queue eligibility and empty-draft checks atomic. Size draft JSON
request envelopes for worst-case escaping and legal metadata independently of
the raw text budget: `MAXIMUM_DRAFT_REQUEST_BYTES` is 3,284,992 bytes. Keep the existing 50-stash count bound and admit at most
8 MiB of serialized stashes per thread, refusing a new stash before clearing its
draft. These bounds keep larger drafts loadable in thread snapshots.

Foreground Android voice is a client-owned handoff into the active destination's
live Chat composer, including an empty draft and all existing structured context.
Android Activity visibility, document visibility, view identity, and destination
matching select the route; the Sedes server never infers foreground state from
request bodies or draft emptiness. Once accepted, composer alone owns submission
and recovery through its ordinary APIs. Pending uploads may retain the combined
draft without sending; refused adoption leaves native recovery intact. Other
thread views and background voice retain direct-input submission and receipts.
Android widget recordings always use this direct path, including when the
destination Chat becomes visible before the recording ends.
All compiled backends implement this through their existing
normalized composer/native input paths and attachment capabilities. Their
provider protocols and private input mappings are unchanged; Grok remains
intentionally unsupported for Steer, while existing capability and targeting
rules apply to the other four.

An agent-to-client notification with no active consumer dependency—an exact
registered descriptor, active profile, and registered handler—may be treated as
unused protocol traffic rather than an unsupported operation. Apply generic
envelope and frame bounds, then discard it without route-specific parsing,
authorization, dispatch, logging, persistence, or payload retention. Keep only
payload-free saturating diagnostic counters; ignored notification count or bytes
must not become a cumulative connection-generation failure budget. This
disposition may apply before, during, and after initialization, but it never
applies to malformed envelopes, responses, reverse requests, protocol
cancellation, or an active notification dependency. An active notification
remains schema-validated and fail-closed; an active pre-initialize notification
remains unavailable unless an explicit bounded release profile permits deferred
handling.

An unknown or unavailable reverse request receives a static method-not-found
response and grants no authority; do not make the request itself connection-fatal.
Unknown responses, malformed or cross-kind ambiguous envelopes, and compromised
correlation remain fatal. Failure or uncertain delivery of the terminal error
response may still fence the connection.

Treat reverse-request concurrency as a current-work watermark. Reject excess
concurrent requests request-locally with a static protocol overload response
before authorization or dispatch rather than closing the provider connection.
Keep active IDs and a bounded rolling window of recent completed or rejected IDs
fail-closed against duplicates, but do not retain every ID for the connection
lifetime or turn replay protection into a cumulative valid-traffic failure.
Replay protection retains IDs only, never request payloads.

A human permission decision may explicitly register
`dispatchDeadlineMilliseconds: null` on its shared ACP reverse-request handler.
This suspends only the authorized handler wait, rather than inventing a long
wall-clock timeout. Initial authorization and terminal response delivery retain
finite budgets; publishing a long-wait result requires fresh session/resource
authorization and current transport authority. Request or connection cancellation
must abort the wait, active-request capacity remains bounded, and non-cooperative
continuations retain their ownership/cleanup blocker. A blocked response write
still fences the connection. Antigravity opts in for native permissions; Grok
intentionally retains its existing finite reverse-request policy. Pi, Codex,
Claude, and OpenCode use their existing native permission protocols unchanged.

Method stability and artifact profile are separate decisions. Enabling an
experimental provider capability can add fields to otherwise stable methods,
responses, reverse requests, or notifications. Inventory the wire actually
used under the negotiated capability and select exactly one stable or
experimental generated definition for each direction; never try one profile
and fall back to another. When an official schema deliberately permits
additive properties, retain explicit Sedes closure and projection refinements
at every consumed boundary, while leaving reviewed record/map fields open.
Project additive provider fields away at the consuming backend boundary unless a
reviewed normalized contract or registered provider feature consumes them. Do not
retain unconsumed additive fields as capability, lifecycle, durability, or other
semantic evidence.

Keep closed metadata key inventories aligned with their selected generated
types. Use exhaustive typed key maps where all generated fields are consumed,
and exercise non-null optional containers in decoder tests. For example,
Codex thread sections include nullable `appearance` with `icon` and `color`;
rejecting that declared field breaks cold reads of sectioned threads even when
the official response schema passes. Unknown fields and malformed declared
values still fail closed at the consuming boundary.

Record artifact provenance: dependency or generator version, provider release
or commit, generation command, relevant inputs, and deterministic drift check.
Do not generate protocol artifacts by invoking an operator-installed runtime
during application startup.

Use one structural authority for each wire shape. Characterization or
equivalence tests may compare an old and new parser during development, but a
production route must cut over atomically and remove the former parser. Never
retain silent parser, SDK, or schema fallbacks.

If an SDK offers useful types or codecs but insufficient transport or lifecycle
guarantees, consume only those parts. Do not surrender the complete connection
merely to claim SDK use.

Characterize an existing backend before extracting common infrastructure,
migrate it without semantic changes, and verify it independently before making
a new backend the next consumer of the extraction.

Private Unix channel assurance may admit a final owned symlink only when its
canonical parent and the resolved socket's canonical parent are owned `0700`
directories and the socket is owned `0600`. Reject directory symlinks and alias
chains; retain both alias and target filesystem identities across inspection,
connection, and Upgrade, and connect to the inspected target. Keep the configured
selector stable for backend identity and accounting rather than persisting a
daemon's changing resolved path. Codex consumes this channel locally and on
sidecar hosts; SSH tunnel delegates also retain its socket validation. Pi,
Claude, and Grok do not expose external Unix endpoints through this primitive.

## Compose one coherent module

A compiled backend module owns its configuration parser, preparation,
factories, persistence adapters, discovery behavior, presentation metadata,
feature contributions, and runtime resources as one bundle.

Preparation validates configuration without acquiring provider resources. An
invalid or unreachable configured backend must not prevent administration of
other backends or the configuration itself. Runtime construction must be scoped
to the server-derived backend instance, target, execution environment, tenant,
and principal. Global singletons must not accidentally combine separate
targets or principals.

Every compiled module declares a startup policy. `composition_only` startup
composes Pi SDK, native Pi, Codex, Claude, Grok, and Antigravity without
connecting to their providers.
`connect_provider` startup is used by OpenCode to discover its effective native
namespace. Production schedules those connections after HTTP and carrier
listeners are ready, with a 90-second budget and a separate startup shutdown
signal. Reserve an unpublished runtime and its namespace claims during
configuration reconciliation, run provider startup outside configuration
serialization, then re-enter reconciliation to validate the captured revision,
fingerprint and environment authority before publication. Superseded attempts
must be disposed; uncertain cleanup retains its reservation and ownership fence.
Retain the backend definition and execution-host authority until pending startup
cleanup is proved, so explicit recovery remains administrable.
Keep one attempt per backend and delay automatic retries after repeated failure;
explicit Connect/Start may retry after proved cleanup. Saving unrelated settings
must not wait for provider readiness. A provider waiting for outbound attachment
must never prevent its own carrier listener from starting. Runtime `start(signal)`
must propagate cancellation through provider acquisition and native startup.
Cancel pending startup separately from normal management and lifecycle drain;
shutdown must preserve the existing ordering for admitted lifecycle operations.

Nested process owners must agree on cleanup proof before releasing ownership.
Claude registers each private CLI group with its outer supervisor before
letting the CLI execute. Match the exact leader identity on acknowledgement
and unregistration. Both owners use the shared group lifecycle. Unknown
registration, surviving groups and unreadable owned identities remain fenced.
The outer worker and the inner SDK worker share one separate managed group.

Operator-gated worker diagnostics must capture original bounded machine failure
codes before backend normalization discards them. Correlate worker generations
and process IDs without logging commands, environment values, credentials,
provider stderr, or conversation content. A native session UUID is permitted
only in an explicitly UUID-validated diagnostic field. Installation-owned
worker launchers propagate only the effective operator diagnostics opt-in and
separate per-PID file destinations; capture failure never changes cleanup or
provider lifecycle semantics. Claude implements worker/session lifecycle
capture. Native Pi captures its owned child exit, RPC/companion failure stage,
and main-side observer/recovery transitions, correlated by Sedes handle and
generation instead of native paths. Suppress repeated identical polling
failures; diagnostic callback failures must not affect transport cleanup.
Shared managed-worker launch/exit records apply to all callers; Pi SDK,
Codex, Grok, and OpenCode retain their existing provider-specific behavior and
introduce no new session diagnostics or capability changes here.

Shared carrier diagnostics must retain process exit evidence and capture the
first bounded forwarding failure before detaching an attachment. Log only
code-owned stages, machine codes, and queue sizes; never provider payloads or
raw stderr. Capture remains operator-gated and observational. Codex and Claude
implement persistent runtime event forwarding capture. Native Pi additionally
retains its process and protocol failure evidence; Pi SDK and OpenCode use the
shared carrier exit evidence without new provider event diagnostics. Grok has
no remote runtime and is intentionally unsupported on this surface.

Runtime diagnostics may declare the server-only `recoveryAction: "stop"` when
proved cleanup is a prerequisite to another Connect/Start. The shared lifecycle
gate consumes this normalized action without inspecting provider error codes;
the action never overrides execution-host or sidecar ownership fences and must
not enter the browser protocol. OpenCode declares it for unproved owned runtime
cleanup, including retained remote cleanup. Its other diagnostics and the
compiled Pi, Codex, Claude and Grok modules intentionally omit this action.
Keep bounded operator guidance consistent with the declared recovery action.
When failed local startup subsequently proves full cleanup, the application
replaces that attempt's cleanup prerequisite with safe retry guidance and keeps
normal retry backoff. This proof must retain the original local authority and
exact failure identity; remote carrier detachment never proves provider cleanup.

Dynamic configuration publishes one complete runtime bundle after successful
startup, using stable live contribution maps rather than snapshots retained by
consumers. The principal-scoped runtime collection owns declared native-store
claims and leases. A provider that supports concurrent processes sharing storage
must keep process ownership separate from storage identity: scope process
fencing and recovery to the configured runtime, and keep session binding guards
keyed by the effective native namespace. OpenCode implements this separation;
Pi, Codex, Claude and Grok retain their existing namespace claims. Replacing/removing a runtime requires the caller to fence admission and
retire its existing borrowers through the entire change; the collection does
not infer idleness. Validate candidate scope and namespace conflicts before
withdrawing a healthy runtime. Withdrawn driver generations reject new work.
A failed close retains its native namespace claim and leases until cleanup is
proven; it must not release ownership and launch a replacement. Backend-local
startup failure leaves unrelated runtimes available and records a per-backend
failure. This shared composition applies to all local compiled backends;
it neither grants remote topology support nor changes provider protocols.

Remote provider modules bind their first acquired service incarnation. A newly
authenticated, ready service with applied configuration invalidates that local
module generation even when saved configuration is unchanged. Replace only
through the existing actor, provider-work, namespace and cleanup gates; retain
uncertain operation receipts and never replay input. Carrier or controller-epoch
changes within the same service do not invalidate the module, and unreachable
hosts provide no replacement proof. Pi, Codex, Claude, OpenCode and Antigravity
implement this shared composition rule for their remote provider runtimes. Pi
SDK's main-owned runtime and local-only Grok do not acquire remote provider
authority and retain their existing lifetimes. Provider-native handle identity
checks remain authoritative across every replacement.

A successor starts only after the bootstrap retires its predecessor and every
process the predecessor launched. Module replacement therefore retires loaded
threads with the `provider_replaced` disposition, and its precheck asks that
disposition rather than counting every non-idle run state. Settled and
self-closed (`provider_handle_closed`) runtimes retire as usual unless their
handle sets `providerServiceReplacementSafe` to false: a runtime can still
appear settled before it observes the replacement. A runtime left
`disconnected` also retires when its handle sets the property to true and the
actor has no in-progress turn, interaction, background work, retirement
blocker, or uncertain submission. Anything else keeps the fence until an
explicit Stop or Restart. A handle that sets the property must close without a
provider effect, prove release without the retired service, and withhold it
while any durable backend receipt remains unresolved. Dispositions:
Pi sets it and releases replaced-service handles locally. Codex's supervisor
recognizes a successor that no longer holds its bound runtime, stops retrying,
and reports `provider_service_replaced`; its handles then set the property
from their in-memory, interaction, goal and durable runtime receipts.
Antigravity's port also releases replaced-service handles locally; a
disconnected handle stops polling and sets the property only when background
work was confirmed idle before the disconnect and nothing else is in flight.
Claude and OpenCode remote handles close themselves after finding the
successor.

Explicit environment control fences all selected backends before issuing one
host command. Keep actor cleanup and module retirement scoped to each backend
so a failed close cannot block siblings that proved release. This applies to
Pi SDK, native Pi, Codex, Claude, Grok, OpenCode and Antigravity wherever
selected. Only Antigravity supplies `boundServiceIncarnation` and consumes
confirmed retirement during explicit cleanup. Capture the service that owns
the handles before issuing the command. The first lease a module borrowed
may have been an unsuccessful lookup. The port must match its pinned service
and own the handle.
Native Pi and Antigravity implement explicit handle release retry. The other
backends keep an unproved handle close fenced. Never use a failed command,
carrier loss or empty blocker list as proof of retirement.

The runtime owns everything it starts: SDK clients, daemons, sockets, SSH
forwards, subprocesses, watchers, and temporary secrets. Startup is bounded;
shutdown stops new work, aborts cancellable work, waits for owned
continuations, and then disposes dependencies. Viewer presence must not own a
shared provider process.

A persistent service that hosts SDKs with process-global account or provider-home
configuration must isolate those namespaces in independently owned workers. A
shared carrier or daemon is not evidence that several backend namespaces can
safely share one SDK process. Embed and verify installation-owned worker bytes
with the sidecar artifact, and keep operator-installed executables outside that
digest-pinning authority.

Every required module contribution must be explicit. Unsupported behavior uses
the typed fail-closed implementation expected by the contract, never an absent
property that causes another backend's default to run.

This includes the runtime's Saved Agent adapter, automation execution policy,
and managed-provider-terminal authority. Adding a backend kind also requires an
audit of every total identity, topology, policy, persistence, and presentation
mapping. Replace implicit `else` defaults that could grant a new backend
another backend's behavior with an exhaustive disposition or a module-owned
contribution.

An owned provider subprocess receives authority at process launch, before any
conversation-scoped request. Construct its executable, arguments, working
directory, and environment from closed typed configuration and an explicit
environment allowlist. User-defined variable overlays use the bounded, typed
`EnvironmentVariableOverrides` contract; never accept an unvalidated process
environment or arbitrary arguments. Preserve reserved Sedes authority, provider
identity directories, loader controls, and platform process controls.
Prove the effective disposition of auto-update, telemetry, shared-daemon or
relay behavior, project configuration, hooks, plugins, MCP servers, external
authentication commands, and other side channels that can alter authority.
Standard output used for protocol framing must contain protocol traffic only.
Treat standard error and malformed protocol payloads as secret-bearing
untrusted input: drain and bound them, redact configured sensitive values, and
never expose raw tails to the browser. Bound frames and queues, classify
partial writes as sent-unknown, and verify owned group cleanup through bounded
graceful, terminate, and kill phases.

Treat inbound and outbound frame-queue limits as flow-control watermarks, not
evidence that valid provider traffic is malformed. Both resolved queue-byte
watermarks must be at least the maximum frame size. When either queue reaches
its watermark, pause or await admission until capacity is available; waiting
must wake on dequeue, cancellation, close, and shutdown. Retain absolute
per-frame, retained-byte, outstanding-request, and semantic projection limits.
A semantic-handler quota may still fence a stalled or side-effecting
dependency, but ordinary finite bursts must backpressure rather than close a
healthy provider. Assemble partial NDJSON frames with a chunk accumulator and
one final concatenation, never by repeatedly concatenating the growing frame.

An asynchronous active-notification watermark may propagate ordered
backpressure through a single framed-protocol reader. The binding retains only
admitted work, one awaiting-admission envelope, and the bounded carrier queue;
later inbound frames resume when handler capacity opens. Do not create an
unbounded lookahead queue, disk spool, or semantic reordering solely to let a
later control frame bypass earlier active traffic. A depended-on route that can
emit high-rate replaceable deltas and must leave response demultiplexing live
uses a reviewed synchronous incremental reducer: authorization and reduction
finish inline, allocate no continuation per delta, and never initiate or await
protocol work. Locally initiated outbound cancellation remains independently
serviceable while the inbound reader is backpressured.

Lifetime bytes read/written and frame counts are diagnostics, not retained
resources. A production transport may leave those cumulative ceilings disabled
when per-frame size, partial-frame buffering, inbound/outbound queue bytes and
frames, pending work, and write deadlines remain bounded. Saturate lifetime
diagnostic counters rather than turning an otherwise healthy long-lived process
into an inevitable protocol failure. Probe and test transports may retain
explicit cumulative ceilings when total traffic is itself the bounded operation.

Do not use a fixed wall-clock response deadline as a turn-duration limit when
the provider's prompt RPC resolves only after the model turn completes. Bound
the outbound frame write, startup, cancellation delivery, and shutdown
separately; after accepted prompt traffic, keep the correlated completion
pending until a provider terminal, explicit cancellation, transport loss, or
owned shutdown settles it. A long-running tool or subagent turn is ordinary
work, not a protocol timeout.

For a read-only acquisition whose result is request-local, a protocol binding
may expose one explicit abandon-on-cancellation option. Once cancellation wins,
a crossed request must settle its bounded protocol cancellation before retiring
the exact pending request, releasing its uncommitted notification cutover, and
delivery-classifying the local cancellation; a proven-unsent request may retire
immediately. Ignore a late correlated response through a bounded disposition
tombstone. Do not weaken unknown-response or ordinary duplicate-response failure,
and do not apply abandonment implicitly to prompts, mutations, or administrative
requests whose uncertain outcome requires connection-level recovery.
An acquisition with a streamed notification side channel may use abandonment
only when its adapter keeps one bounded, payload-free draining disposition
until the exact source-defined end marker, discards the abandoned stream under
that disposition, and refuses a successor acquisition of the same stream in
the meantime. When the reviewed source legitimately emits no side-channel item
for an empty result, a synchronous one-shot abandoned-settlement observer may
release that disposition when the exact late response envelope arrives. The
observer receives no response payload and must not perform protocol work.
Without either exact end signal, keep the request correlated through its
settlement cutover instead of risking late-stream adoption.
If the source promises a tail end but never delivers it, a bounded adapter
deadline must retire the retained drain and replace the unsafe connection
generation. Do not simply admit a same-stream successor: without a native
request identity, a late tail cannot be distinguished from that successor.

Do not assume that a request response is a delivery barrier for side-channel
notifications merely because the provider queued those notifications first.
When the response advertises an exact chunk count, the adapter must keep the
acquisition active until it observes that count and the source-defined final
marker, or fail/abandon it through the same bounded request-local path. This is
especially important when the provider uses fire-and-forget notification
forwarding: the response can reach the transport before already-queued chunks.

A persistent runtime carrying several native conversations must preserve each
conversation's notification/receipt fence without making unrelated conversations
wait for its output. Derive scheduling affinity only from reviewed provider
routes and bounded pending-operation/request correlation. Runtime lifecycle
changes and unclassified messages retain a runtime-wide fence. Keep this
scheduling private to the backend; it does not grant conversation authority or
replace native generation and snapshot-cursor checks.

When a provider instead defines a resume response as an exact durable snapshot
cursor and assigns newer records to the live notification stream, hydrate only
from that cursor. Buffer matching post-response notifications in inbound order
under explicit count and byte limits, atomically install the cursor-bounded
snapshot, and replay the buffer through the ordinary live reducer before
switching to direct delivery. Overflow, undecodable input, generation change,
sequence contradiction, or replay failure must fail closed. Do not page from an
unbounded moving head and repeatedly wait for a quiet interval: an active turn
may produce output continuously, so quiet-window reconciliation can starve
correct attachment indefinitely.

For older-page reads whose native cursors remain valid as the live tail advances,
fence the captured cursor authority and daemon generation rather than every live
projection install. Recheck after asynchronous hydration and artifact capture;
replacement authority must invalidate in-flight work even if reconciliation has
already restored a ready runtime. Keep the existing scoped cursors and count,
byte, and deadline bounds.

When a backend irreversibly fences or closes a conversation handle, it must
publish a backend-neutral invalidation before releasing its dependencies. A
cached conversation actor must retire that handle and reacquire a fresh one on
the next open; repeatedly returning a known-closed handle is never a valid
retention policy. Emit `provider_handle_closed` exactly once on every such
terminal path before clearing raw subscribers; deliberate owner-requested close
does not fabricate that provider invalidation. Normal idle retention remains
separate, and active turns are never eligible for idle eviction.

Bound resident conversation runtimes through one backend-neutral actor-manager
budget value, not independent per-backend session limits. Apply that value
independently to each tenant/principal execution environment: all backends and
workspaces on one environment share its pool, while distinct local or SSH
environments do not. Admission must reserve a slot synchronously, compare
eligible idle candidates across direct and coordinator-owned actors in the same
pool, and await proven cleanup of that pool's oldest candidate before attaching
another provider handle. Only the actor's atomic idle-close operation authorizes
pressure retirement; carrier loss, a cached disconnected state, or a
coordinator observation alone does not. Preserve the original idle deadline
across passive loaded-state reads, and fail closed when cleanup cannot be
proved. A provider worker may retain a substantially higher fixed hard guard
solely as a last-resort leak boundary, but it is not an independent product
concurrency policy.

Inventory whether the provider protocol can inject or update a scoped shell
environment or equivalent execution configuration after process launch. This
is distinct from the daemon's ambient process environment and can be the safer
carrier for per-thread or per-turn Sedes endpoints and capabilities when one
provider process serves multiple sessions. Use it only after proving the exact
scope, application boundary, child-process inheritance, update/rotation,
replay/persistence, redaction, and generation-loss behavior. Prefer a
least-privilege opaque, transport-bound capability that re-resolves current
server authority; never inject a principal bearer token or long-lived ambient
credential merely because the provider accepts an environment map. Prevent
provider config, transcript/history, diagnostics, and unrelated sessions from
retaining or exposing injected values. If the backend lacks a safely scoped
native carrier, omit that presentation or isolate it behind a narrower process
boundary—do not silently fall back to a process-global secret.

User variables have two distinct application boundaries. Environment and
backend **startup** definitions merge only when Sedes owns provider launch.
Externally owned Codex sockets and in-process Pi do not support that boundary.
Saving startup definitions while a provider exists must preserve its launch
environment and expose `startupEnvironmentPending`; only explicit restart
applies them. A provider that proves it has never launched may be prepared with
new definitions before first launch. Unknown process state must not be treated
as stopped. Include host-inherited startup definitions in provider fingerprints,
but never resolved secret bytes. They are not sidecar transport configuration.
After a main-server restart, reattach to a retained remote provider by stable
native configuration identity even when startup definitions have changed. Keep
its applied launch environment and report the pending definitions until an
explicit provider restart. Initial observation must recover the retained
fingerprint without launching a provider.

Provider work can outlive main in a service-owned runtime that journals
per-thread events until main acknowledges them. The runtime's administrative
inspection then reports `retainedThreadIds`: the application threads whose
retained work (a running turn, a pending interaction or input, or
unacknowledged output) needs a main attachment. Whenever main inspects the
runtime, which it does soon after startup, after the service's controller
changes, and for every lifecycle preview, it opens those threads one at a time
within the shared conversation-runtime budget only while an admitted backend
module exists and both the backend and its environment have automatic connection
preferences. Recheck that same module and admission before queued discovery and
each thread acquisition. Deduplicate passes by module lifetime, so an unfinished
pass from a retired module cannot suppress its replacement or clear the
replacement's in-flight marker. Existing-only inspection during
explicit Disconnect remains read-only and must not create thread actors or
invalidate its own lifecycle confirmation. Their output is then applied and
acknowledged instead of overflowing the owner's retention bound. A pass cut
short at the budget retries at the next inspection. Inspection uses the
existing recovery attachment and never launches a provider. The inspection
may also report bounded `activity` counts (running turns, background work,
pending interactions, and conversations with unacknowledged output) that
interruption previews show; absent counts are not zero. Claude's persistent host
reports both. OpenCode reports retained thread IDs and conservative blockers;
its absent aggregate activity counts remain unknown. Codex's runtime-wide attachment already records and
acknowledges retained outcomes without a thread handle, and Pi, Grok, and
local Claude workers end with main, so they report neither.

Main also recovers Sedes-accepted work without a runtime report. Once startup
recovery of queued inputs, completion callbacks and uncertain mutations has
finished and HTTP is listening, a background pass opens bound, available,
non-archived threads with a correlated `submission_completion_observations` row
accepted within the last 24 hours and no observed terminal outcome. Parked
threads are included because their completion wakes them. The pass repeats when
a backend module is applied and at the same inspection and outbound-reconnection
points as retained work, under the same module and connection-preference
admission. Each module generation opens such a thread at most once, and
retries one whose attachment failed only after an outbound reconnection. A
module can be applied before its provider connection is ready, so a retryable
unavailability or the runtime budget defers the thread instead, and the pass
retries with bounded backoff. Provider-reported retained work keeps priority
for runtime slots: a recovery pass waits for the same module's in-flight
retained-work pass before opening its candidates, and at startup and module
application, when it has candidates, it first completes the existing-only
inspection, so retained work reported then attaches first. Server readiness never awaits
the pass, and shutdown drains it and cancels pending retries. Attachment is the ordinary acquisition that
opening the thread performs, so it may launch a main-owned provider. The open
row is a hint, not proof of running work: attachment must report a running
turn as running and close the row only from authenticated terminal evidence,
never by time or idleness, and never resend input. A row can stay open when the
evidence is outside the attached history window or unreadable. Every backend
module declares `unresolvedSubmissionRecovery`: `attach` when its attachment
meets these rules, or `unsupported` when its history would report a cut-off
turn with a false outcome. Pi SDK declares `unsupported`; Codex, Claude,
OpenCode, native Pi, Grok and Antigravity declare `attach`. Turns started by
another native client or by a provider continuation without a Sedes submission
are not covered.

**Execution** definitions are principal-owned Environment → Backend → Saved
Agent → Thread layers. Capture definitions and provenance transactionally before
native creation, fence the preview's configuration and agent revisions, and
persist the immutable snapshot. Agent and template records retain only their
own overrides. Forks inherit the source snapshot; a supplied thread map replaces
the source thread layer, and mutation retries must reject a different map.
Keep that retry fingerprint with the durable fork attempt and preserve it in
the abort tombstone when deleting an uncreated child. Requests rejected before
reservation must not consume a separate lifetime quota for future forks.
Absent override restores inheritance; `unset` removes a variable, and a literal
empty string is a present value. Ordinary terminals use environment execution
defaults at launch. Existing processes and snapshots are not edited by a save.

Resolve secret references on the actual execution host at the execution boundary
through admitted operations, never in browser responses, durable snapshots,
receipts, diagnostics, command-line arguments, or configuration fingerprints.
Native Codex/Grok stderr is drained without retaining raw text; bounded byte
counts, exit status and classified transport errors remain available. Codex
mutation fingerprints combine immutable definition identity with sanitized
shell-policy metadata. Pi shell admission retains an opaque invocation identity
and variable names, while excluding resolved values.
Preserve protected file ownership/mode and replacement checks. Merge generated
Sedes capability variables after user variables. Apply explicit deletions too.
Codex uses session shell policy on start/resume/fork, independent of agent tools;
Claude uses per-query subprocess environment; Grok uses per-session process
environment; Pi applies it to local, remote and isolated Bash. Never mutate
`process.env` to implement thread scoping. Native managed-terminal handoffs with
unproven snapshot preservation must be explicitly unavailable for configured
threads rather than silently dropping variables.

Never assume a generic config or `_meta` map is a secret channel, a resume call
updates an already-loaded session, a session value can rotate per turn, or a
fork, subagent, MCP server, hook, remote executor, or tool subprocess inherits
(or does not inherit) it. Prove merge precedence, each destination, and
redaction/persistence behavior against the admitted executable/profile. Reissue
and reinject scoped capabilities at the authoritative lifecycle boundary
rather than mutating a shared daemon environment.

Prefer a provider-supported shared process or client when its protocol can
truthfully multiplex the required sessions. Do not choose one process per
thread merely as a conservative implementation shortcut. If a requested
per-thread feature cannot be narrowed inside the shared topology—for example a
process-scoped sandbox, network, environment, credential, or tool policy—stop
before changing the topology and discuss the product tradeoff with the user.
The explicit choices include one uniform shared policy, separate pools keyed by
the fixed policy axis, one process per thread, or leaving the feature
unsupported. Record the selected boundary and test multi-session routing,
failure blast radius, resource ownership, and cleanup accordingly.

One Sedes module runtime per principal/backend instance permits internal
multiplexing; it does not prove that one provider process is safe for every
workspace or thread in that runtime. A shared process or client may serve only
sessions that share every authority fixed at creation, including execution
environment, native home/config authority and any provider-exposed account
binding, startup working directory, configuration sources,
sandbox/network/tool policy, and enabled extension surfaces. Include every axis
the provider cannot narrow later in the pool key.
Route responses, notifications, reverse requests, interactions, and
cancellation by exact session identity, document the failure blast radius, and
invalidate every affected generation together. A later session `cwd` or
workspace parameter does not narrow authority already acquired at process
startup.

The normalized Force reset control is also a runtime recovery boundary, not
only a database cleanup operation. Its preview must fingerprint the exact
server-derived application runtime entry or actor generation, normalized run
state, and active turn when present. A commit may reset a loaded runtime even
when no other unresolved Sedes record exists, but only while that evidence
still matches. After commit, retire that exact actor and its bindings even when
it is running or has browser subscribers, then attach the replacement to the
same retained event hub and publish an authoritative baseline. A still-starting
entry needs its own generation and cancellation controller; wait for its
establishment cleanup before replacement. If close or cleanup is not proved,
retain a fenced/poisoned entry and never create a competing runtime or
synthesize idle. Receipt replay is observational and must never retire a newer
generation. This contract is backend-neutral and shared code must not branch on
provider identity.

Force reset also attempts to release the exact provider interactions it abandons. After
the durable commit and before replacing a runtime, send each abandoned
provider-owned interaction the normalized `cancel` response through its owning
runtime, and wait at most 10 seconds in total. This cancellation is not a user
response: record no shared user-response receipt, never report it as provider success, ignore its
failures, and never let it block or undo the commit. A backend may retain private
dispatch evidence to prevent repeating a native cancellation. Every backend that
advertises interaction kinds must map `cancel` for each kind to its native
cancel, decline, or dismissal, or reject it without side effects with its exact unsupported disposition when a resident native owner outlives
the handle. Actor replacement alone must not be claimed to release that request. Record each backend's disposition in
[Blocking interactions](blocking-interactions.md#compiled-backend-audit).

The scoped thread event registry must retain the same hub while a runtime
owns it, including establishment and periods without browser subscribers.
Quiet application reads and cache eviction cannot remove that owned hub:
application events and actor projection events must reach the same stream.
Release runtime ownership only after binding cleanup; browser subscriptions
remain an independent reason to retain the hub. This shared lifecycle applies
to all compiled backends without changing their capabilities.

A provider may announce a subordinate native session and immediately emit that
child's frames on the same owned connection. Do not create a Sedes thread,
durable binding, or independently visible conversation merely to consume those
frames. If Sedes consumes the parent-side announcement, project it through
the normalized collaboration/tool activity contract. Durable lifecycle
updates retain their provider event identity for replay conflict checks, while
metadata-free live progress may compact the already-authenticated activity but
must not invent a durable event identity. Keep one stable normalized item as
that activity advances, retain only compact hidden state if an unsettled
activity leaves the display window, and release it at settlement. Boundedly
ignore unconsumed child transcript and tool notifications without persisting
child identity or merging child content into the parent timeline. This passive
notification disposition grants no reverse-request, permission, session,
persistence, or side-effect authority; those paths remain exactly scoped and
fail closed.

Do not expand that blast radius merely because one known notification has
malformed provider-owned parameters. Validate the bounded envelope and one
exact release-selected parameter definition once. If that structural failure
still leaves one release-reviewed, bounded session identity, publish only a
closed failure marker to that session and require an authoritative resnapshot;
other sessions and pending RPCs may continue. The routing path must be explicit
per method/profile and drift-tested against the pinned artifacts—never inferred
by generic property probing—and the marker must contain no provider parameters,
validator output, cause, or stack. Unknown methods, malformed envelopes,
snapshot failures, and missing, ambiguous, or invalid routing evidence remain
connection-fatal.

Keep a compiled SDK/protocol pin distinct from operator-runtime admission.
Generated artifacts and the production parser profile must have exact,
reproducible provenance, but an operator-managed provider subprocess should not
be rejected solely because its executable version differs from the artifact's
release. Where the provider promises backward compatibility, admit a documented
compatible runtime floor or range and verify the required protocol profile and
capabilities at startup. A newer compatible executable continues to use the one
pinned parser/profile; it does not silently enable new methods, fields, or a
fallback schema. Reject runtimes below the floor, malformed or explicitly
excluded releases, and any runtime that fails the required behavioral/profile
checks.

Do not digest-pin an operator-installed provider executable. Canonical path,
regular-file and execute permission checks, bounded release probing, closed
server-owned arguments/environment, and required behavioral validation are the
appropriate admission boundary; replacement by the same operating-system
account remains within that account's authority. Digest and build-identity
verification belongs to Sedes-owned artifacts that Sedes builds, transfers, or
installs, such as managed workers and sidecars.

When an externally maintained runtime identity outlives a product rename,
compatibility may admit only the exact inventoried historical runtime prefix
while continuing to require the current client identity returned by the same
handshake. Keep current writes and initialize requests current-only; do not
admit an old client suffix, unrelated prefix, or permissive product-name
fallback.

An exact executable-version pin is an exceptional safety restriction, not the
default. Use one only when evidence shows that compatibility cannot be
established—for example, an unstable wire contract or a release-specific
security, delivery, lifecycle, or persistence invariant. Document that
evidence, the affected surface, operator-facing failure, and the process for
admitting the next release. Expanding compatibility requires artifact review
and focused conformance (plus an authorized live-provider check when the
behavior cannot be proved offline), never a second parser or permissive
fallback.

Treat the protocol or SDK profile as immutable code-owned metadata of the
compiled backend module, not as operator configuration or durable backend
identity. Production composition must materialize that metadata before
provider-native or Sedes state opens and pass the exact resolved configuration
through preparation, migration, and reconciliation. Startup reconciliation
persists a changed compiled profile atomically, increments the backend
configuration revision once, and preserves the backend ID, connection profiles,
thread bindings, and provider-native identities. The database may constrain
the stored profile's shape but must not duplicate provider-release values whose
authority belongs to the compiled module. Direct and non-adjacent Sedes upgrades
or deliberate rollbacks follow this same reconciliation path; changing an
existing backend ID to a different backend kind remains an identity conflict.

Keep the shared operator configuration parser provider-neutral at this
boundary. It must not import provider release constants, duplicate an exact
release or compatibility line, or accept an operator-selected protocol profile.
Production composition must resolve every configured backend through the
compiled module catalog before acquiring provider-native or Sedes state
authority and before database migration or reconciliation. Enabled and disabled
backends receive the same code-owned profile and must validate their complete
provider-owned configuration and target shapes. A disabled backend contributes
no native namespace or store and remains impossible to instantiate. For every
compiled backend, test that catalog resolution supplies its exact profile and
that stale or tampered persisted profile evidence fails the runtime-generation
integrity gate before a runtime can acquire provider authority. Also test that
normal startup reconciliation replaces an older persisted profile with the
compiled value without changing backend, profile, thread, or provider-native
identity.

For a provider-owned native store, derive one deterministic namespace from the
effective provider home/config authority and prove every discovery, history,
create, and resume helper uses it. When provider configuration permits omitted
path overrides, resolve native defaults in the account and execution environment
that own the provider. Document explicit-over-native-default precedence and
validate the resulting authority before opening the SDK or native store; never
resolve an SSH default through the main server's environment. Treat native authentication as opaque
provider-managed state: preserve reviewed native home/config selectors, let the
provider read and refresh its credentials, and do not copy, parse, persist, or
rotate provider secrets. Establish availability through a bounded
provider-native auth/status operation or a classified auth-required protocol
response; never require Sedes to inspect credential files.

A native-store namespace identifies storage/config authority, not authenticated
account identity. Credential refresh or account replacement within that home
therefore preserves the namespace unless the provider exposes a stable opaque
account identity and the backend explicitly binds to it. Document that
continuity limit and do not claim cross-account isolation that cannot be
proved. If a feature semantically requires fixed-account continuity, it must
fence or rekey on provider-supplied opaque identity change or remain
unsupported.

Production should use the operator-selected native provider installation and
its normal home/config/authentication lifecycle by default, matching the
provider's own CLI or SDK. A disposable provider home, copied test credential,
synthetic config tree, or process/filesystem sandbox belongs only to an
explicitly isolated probe or test profile. Keep that machinery outside
production runtime composition and registration; evidence collection must not
silently become the application's credential or native-store manager.

For a provider with a base protocol plus optional or private extensions,
maintain a reviewed protocol profile that lists every required method,
notification, reverse request, metadata field, terminal signal, and capability
probe. A successful base-version handshake does not prove an extension. Parse
each used extension through a closed provider-private schema and release guard.
A missing or changed core profile requirement is an incompatible runtime and
an application-startup failure. An optional extension is omitted from
capabilities unless operator configuration explicitly requires it, in which
case the runtime is incompatible. Unknown events may be ignored only where the
protocol permits forward compatibility and must never serve as mutation
acceptance, turn completion, interaction recovery, or settings evidence.

Classify runtime-start failures before converting them into unavailable health.
Scope mismatch, invalid or incompatible configuration, native-store ambiguity,
persistence failure, and inability to establish a required security invariant
are application-startup failures. A syntactically and securely configured
provider that is merely unreachable, unauthenticated, or temporarily unhealthy
may remain registered as unavailable only when the module publishes that state
and every driver mutation fails closed. Backend-local recovery must not hide a
structural safety failure from shared startup composition.

## Publish compatible runtime drift as an active advisory

A runtime that remains compatible but is newer than Sedes has tested stays
available. Its backend module contributes one bounded, provider-neutral active
installation advisory scoped to the stable backend instance ID and configured
display label. Provider-native assessment data does not cross that boundary.

Active installation advisories are process-local computed state. They refresh
the authoritative application snapshot when the assessment changes, but are
not persisted and have no dismissal, unread, acknowledgement, or resolved-
history semantics. Use a stable advisory ID within the backend instance and
replace the current assessment rather than accumulating one warning per probe,
connection, target, thread, or observed version. Every compiled backend must
explicitly contribute either its source or the shared empty source.

The composite projection is bound to one authenticated tenant/principal scope,
includes an explicit application-level source for non-backend conditions, and
denies cross-scope reads and subscriptions. One shared maximum applies to each
final aggregate; explicit application and per-backend-instance quotas are
chosen so the application source plus all 32 configurable backend sources
cannot exceed it. The final projection still rejects aggregate overflow and
duplicate normalized IDs. Assessment bursts use latest-state dirty-bit
publication: at most one snapshot is in flight and one follow-up is pending.

## Capabilities are promises

A capability may be advertised only when the exact resolved backend instance,
target, execution environment, workspace, thread, and runtime generation can
perform it now. Projection and mutation enforcement must consume the same
authority.

Capability checks must cover:

- current configuration and policy revision;
- provider/runtime health and generation;
- thread lifecycle and active operation;
- required execution-environment facilities;
- feature registration and schema version; and
- any concurrency or confirmation rule.

The shared mutation gateway admits a registered rename during an active turn,
but requires an idle or failed thread for compaction and settings actions. A
backend that advertises rename must apply it while a turn is running instead of
adding its own idle gate; otherwise Sedes offers Rename and the backend rejects it.

Unsupported behavior is a normal disposition. Omit the capability and reject a
direct request. Do not expose disabled imitations, infer support from a provider
name, or silently route to another target or environment.

Provider-feature capability revisions and application capability revisions are
distinct. A feature action uses the feature revision for compare-and-swap and
receipt replay; application-owned gating such as read-only state advances the
application revision without inventing a new provider revision.

Provider-feature lifecycle coupling is owned by that backend or feature
module. Shared mutation services must not hard-code a provider feature ID for a
post-submit, post-interrupt, copy, fork, or cleanup effect. Each feature defines
whether and how its state transfers or reacts; an unrelated backend must not
inherit the behavior.

## Normalize history and live events

Turn-summary delivery uses the same normalized turn IDs across all backends. Supply complete source turns and items for the existing digest check. The application adds summary descriptors to browser snapshots, prepends, single-turn seeks and upserts. Materialize and reconcile at the publication boundary so a settled source edit clears its prior summary before a viewer can display the edited reply. After a turn enters the projection, streaming its in-progress text requires no summary reads or hashes. Native provider history, fork revision and provider protocols remain independent of the overlay revision.

Provider-private history caches must retain their exact principal, backend,
execution environment, workspace, and native-session scope. Suppressing an
unchanged transcript must not suppress permission events, operation receipts,
transport recovery, or independently changing child activity. Use authoritative
change evidence for every dependency; quiet foreground state and absent provider
notifications cannot establish that a native store is unchanged. Bound retained
resources and release them on owner shutdown. Antigravity implements this with
execution-host reader workers, SQLite connection revisions, and conditional
history transfer. Pi SDK, native Pi, Codex, Claude, Grok, and OpenCode retain their
existing native acquisition contracts; they do not consume this private protocol
or acquire an Antigravity cache.

Establishing an unmaterialized conversation from metadata must refresh any
scoped, generation-bound capability needed to admit its first input. An empty
transcript does not refresh feature authority or confirm native execution
settings. Codex refreshes Fast-mode capability for both legacy and paginated
empty threads, resolves explicitly disabled Fast mode to durable Standard
intent, and keeps unknown capability fail-closed without replaying native or
managed-TUI settings. Cancellation and generation changes must prevent stale
projection installation. Pi, Claude, Grok, and OpenCode do not consume this
Codex-private feature; their existing establishment paths remain unchanged.

An empty metadata shell is not proof that a missing history source is safe to
ignore. Codex accepts its exact missing-source-rollout rejection only for an
idle paginated root with no preview or known turns, after a same-generation
full-history read confirms that the native conversation is empty. Nonempty
history, forks, subagents, other errors, and changed binding evidence fail
closed. This recovery never confirms acceptance of an abandoned first input.

Equality checks that suppress redundant projection work must include
server-private authority metadata such as turn completion correlations. Retain
metadata-only changes before deciding whether the browser needs a delta; an
unchanged visible transcript does not make its admission evidence unchanged.
All compiled backends use this shared projector rule. Live
progress also requires explicit backend provenance; Grok has no producer.

A validated provider notification with no transcript or authority effect may
have an explicit advisory-only disposition. Classify exact supported methods
at the backend boundary; do not treat all unknown notifications as harmless.
Malformed scoped notifications, genuine sequence gaps and changes to history
or authority must retain their recovery behavior.

Confirmed failed turns carry bounded `failure.message` metadata, separate from
provider transcript items and transient runtime notices. Backends select a
provider-authored diagnostic; the shared projector supplies a generic explanation
when none was retained. Failure metadata is valid only on failed turns. Snapshot,
live update, older history and targeted seek must agree; enriching a missing
diagnostic publishes a turn revision, while replacing an observed diagnostic
requires an authoritative resnapshot. Never infer failure from a retry warning,
a tool error, cancellation, or unknown delivery outcome.

Automatic model retry is principal-owned application policy, shared by Pi,
Codex, Claude, Grok, and OpenCode. After a newly observed confirmed failed turn,
the application consumes one durable thread allowance and waits ten seconds
before admitting a new ordinary input, `Please continue from where you left off.`
It never replays the accepted user input or invokes a provider's inference retry.
The queue records server-authorized automatic-retry provenance and retains the
original execution source (including automation restrictions) without creating
another automation delivery. Provider-native retry loops remain independent.
Exclude a failed turn with any completion callback, including one
already materialized or cancelled: callbacks stay tied to the original
operation, and their caller owns subsequent work. Match callback obligations against
all accepted inputs correlated to that exact failed turn, within the same
tenant, principal, and target thread; a callback on unrelated work does not
exclude an ordinary message.
Successful completed replies and newly observed successful model/tool activity
in ordinary work reset the allowance. Intermediate feedback in a turn whose
latest materialized application input has automatic-retry provenance does not
re-arm it; that turn must complete successfully to restore the allowance.
Capture that provenance from the canonical input on the exact response turn,
before deferring its observer. Unknown input origin cannot authorize a reset.
Partial streaming text, automatic follow-up admission, and history replay do
not reset it. Newly accepted non-retry input starts independent work.
Reset the allowance in the guarded acceptance transaction for Submit and
Steer, including recovery. A later Steer can be accepted before an earlier
Submit, so a sequence watermark cannot identify a new acceptance. Migration
207 removes that watermark while preserving spent allowances. Cancel delayed
retries after commit and recheck pending failures before dispatch.
Codex may instead recover native autonomous work through its existing Goal
resume operation. Keep live Goal participation and recovery eligibility
backend-private and bounded to the current attached turn. A Goal must have
been observed active for that turn; a blocked or paused baseline alone is not
proof. If the exact failed Goal turn consumed a routed notification, native Resume cannot identify the consuming operation on the resumed turn. Leave the Goal for explicit resume and preserve its retry allowance. Ordinary automatic retry inputs carry the failed turn’s voice and onward-routing decisions. Route live terminal Goal outcomes to retry policy independently of
submitted-input completion bookkeeping. Resume preserves the existing objective
and counters, and consumes the same durable allowance. Only terminal success
restores the allowance for Goal turns. Pauses, clears, replacement, limits,
newer work, and owner changes prevent recovery. Re-read native state and recheck
application admission before the effect; persist the recovery intent and
reconcile uncertainty without a second mutation or ordinary-message fallback.
Stop, newer input, unavailable/replaced owners, and disabling the account policy
cancel pending admission. Recheck the exact failed head, current binding,
available workspace, interactions, operations, and queue before committing the
new input. Restart does not resurrect a delayed retry or restore its allowance.
Pi SDK, native Pi, Codex, Claude, OpenCode, and Antigravity can publish failed
turns; Grok's present protocol
has no confirmed failed-turn outcome, so its uncertain submission outcomes do
not authorize automatic input. Any future backend reporting confirmed failure
uses this same application queue path unless it explicitly implements the
server-only native-work recovery contract. Pi, Claude, Grok, and OpenCode do not
implement that optional contract; Codex alone uses it for live Goal work.

Pi derives the final diagnostic after retry settlement and reconstructs it from
native assistant records. Cancellation during retry backoff is retained as
conversation-authenticated non-message metadata, since Pi does not append an
aborted assistant record in that case. It remains interrupted after reopening.
Codex uses native turn errors and retains terminal
notification details for its existing exhausted-recovery projection; cold reads
show only evidence retained by the provider. Claude stores the selected diagnostic
in its existing scoped write-once terminal receipt; old receipts have no detail.
Claude maps declared startup-failure reasons to fixed explanations instead of
storing startup stderr, and selects one non-stack diagnostic line from other
terminal results.
Grok exposes no confirmed failed-turn outcome in its current admitted protocol;
its submission errors and unknown-outcome recovery remain separate.

The current error presentation follows authoritative failed run state and the
newest failed turn. New admitted work clears the current display; a rejected Send
does not. Historical details remain quiet and do not drive the sidebar. Dormant
thread summaries retain their existing loaded-runtime-only status behavior.
Diagnostics use selected plain text with bounds and narrow credential-pattern
scrubbing, not raw errors, provider payloads, stacks, or stderr. This is not a
claim that arbitrary provider text is secret-free. Failed-turn diagnostics remain
visible in both activity modes without exposing hidden operation details.

The store, selection rules, and timeline behind these rules are described in
[Usage accounting](usage-accounting.md).

Recorded accounting is opt-in through the installation-owned
`SEDES_EXPERIMENTAL_USAGE=1` main-server environment setting. A disabled
`UsageSink.enabled` must prevent creation of usage normalizers, history scans,
and usage-only runtime leases or subscriptions, not merely discard database
writes. Pi SDK, native Pi, Codex, Claude, OpenCode, and Antigravity implement
this gate; Grok remains
explicitly unsupported. Provider delivery acknowledgements, normal conversation history,
and live context occupancy must continue when accounting is off. Main-server
recovery, report routes, and browser query subscriptions obey the same setting;
existing accounting remains persisted. No provider or sidecar protocol flag is
needed, and native provider recording is outside this policy's authority.

Live context and transcript counters are volatile thread-owned observations.
Use the provider's current context measurement or a qualified latest-request
estimate with the matching model window; never substitute cumulative billing
counts. Clear invalidated values on compaction, model/authority changes, and
failed reads, and fence late responses from older query/observation generations.
A `usage_changed` event replaces the whole snapshot, so preserve valid counters
when changing or removing context. Telemetry cannot block send or Stop, launch a
runtime solely for the meter, or depend on the recorded-accounting opt-in.

| Backend | Current context and ordinary Session stats |
| --- | --- |
| Pi SDK | Native current context and transcript counters. |
| Pi | Attached sessions report native current context and model window plus transcript counters; post-compaction occupancy stays absent until measured again. Detached history reports counters only. |
| Codex | Native context occupancy; transcript counters intentionally absent. |
| Claude | Bounded, coalesced summary reads against the current query plus transcript counters. |
| OpenCode | Latest measured assistant occupancy and matching catalog window; counters cover the full retained active branch. |
| Grok | Intentionally unsupported; no invented values. |
| Antigravity | Attached sessions can report ACP context usage plus native transcript counters; passive history reports counters only. |

Provider-billed work outside an assistant response must enter the normalized
[`UsageSink`](../../src/server/usage/contracts.ts) without fabricating a message
or changing run state. Capture native evidence before lossy presentation, under
admitted tenant/principal/thread ownership and a native namespace independent of
connection aliases. A reconnect is not a new accounting epoch. Retain metric
presence, normalization version, model/provider dimensions, and coverage; absent
values are not zero and native correlations do not prove request cardinality.

Pi SDK, native Pi, Codex, Claude, OpenCode, and Antigravity implement durable
capture through this boundary.
OpenCode currently reports partial main-session coverage; child usage and request
counts are unproved. Grok explicitly declares `usageAccounting: "unsupported"`. Live `UsageSnapshot` and
`usage_changed` contain only context occupancy and transcript counters; token,
cost, and request totals come solely from accounting reads. Query-wide cumulative
facts cover lower-scope evidence rather than being added to it. Turn allocations
must establish native identity and attributable intervals; session completeness
never silently upgrades turn completeness. Copied ancestry requires scoped proof.
Completeness is relative to the declared measurement scope: complete main-agent
counts do not imply captured subagents. Keep scope restrictions and unknown model
metadata distinct from numerical capture gaps; neither alone makes counts partial.
Explicit partial facts remain authoritative. Claude's current normalizer retains
its conservative partial result facts pending a replay-safe normalization update:
reclassifying the same stable result receipt would otherwise conflict with saved
evidence. This is a deferred classification correction, not an SDK claim of
missing main-loop tokens.

Completed turns may separately carry optional volatile `throughput` metadata:
`{ outputTokens, requestDurationMs }`. This is a thread-runtime performance
measurement, independent of the experimental accounting gate, and never token,
cost, or request-count authority for accounting reports. `UsageSnapshot` and
`usage_changed` remain unchanged. Do not persist the measurement, reconstruct it
from native history, or use browser arrival times. Match the numerator and
denominator to exactly the same observed main-agent model requests; output
already includes reasoning. Request duration includes provider startup, network
latency, and retries within a stream, but excludes tools, approval waits,
compaction, auxiliary work, and gaps between requests. Missing, invalid, failed,
or interrupted request evidence suppresses the whole turn's rate. An emitted
error response still invalidates the turn when SDK retry or context-overflow
recovery later succeeds.

The required backend capability `turnThroughput` has these dispositions:

| Backend | Turn throughput |
| --- | --- |
| Pi SDK | Supported through native request-lifecycle observation on main in every supported workspace topology. |
| Pi | Supported for continuously observed completed turns with matching native request-duration and output-token evidence. Missing or interrupted observation suppresses the measurement. |
| Codex | Unsupported; current turn wall time is not model-request duration. |
| Claude | Unsupported until request timing and matching output scope are established. |
| Grok | Unsupported; no admitted main-agent token/timing pair. |
| OpenCode | Unsupported; native message timestamps do not establish matching main-agent model-request duration. |
| Antigravity | Unsupported; native step timestamps do not establish matching main-agent model-request duration. |

The actor rejects measurement-bearing snapshots and history/seek results when
the backend capability is unsupported. An unsupported live measurement or a
capability withdrawal with retained measurements requires authoritative
projection recovery before publication; failed recovery leaves the last valid
projection explicitly stale.

Keep the optional metadata on completed normalized turns only. Retain at most
100 completed measurements per resident Pi handle, preserve them through live
updates, projection replacements, bounded history/seek, activity summary views,
and reconnect checkpoints, and clear them on runtime disposal. A replacement
that lacks a measurement must clear it rather than merging an obsolete value.
Forked or newly opened runtimes do not inherit measurements. Test truthful
unsupported capabilities, accounting-disabled operation, missing evidence,
duplicate terminal events, and lifetime boundaries alongside successful capture.

A cumulative counter that resumes above zero, for example from provider totals
saved by an earlier process, is not new work. Pass its starting value to
`open()` as `reportedBaseline` when the series is created, so the service
counts only the increase and treats a fall below it as a regression, never a
negative charge. Keep the evidence as the provider reported it; do not
subtract in the backend or estimate the start from transcript arithmetic. Use
provider evidence that no work has happened yet as a proven start; otherwise
pass the first observed value as an `unknown` start, which leaves earlier work
out and records `unknown_baseline`. A reopened series keeps its first
baseline and ignores one offered on reattachment. Audit per backend:

| Backend | Resumed cumulative counters |
| --- | --- |
| Pi SDK | Not applicable: native entries are additive and keyed by entry. |
| Pi | Not applicable: authenticated native entry identities supply additive facts; verified copied fork entries do not add new spend. |
| Codex | Not used: one counter series per thread across warm resume and reconnect; a fork child's counter stays non-contributing, with turn intervals charged. |
| Claude | Each resumed, forked, or reattached query opens its series at its first result. The startup message's own zero-turn result is a proven start; any other first result is an unknown one. |
| OpenCode v2 | One persisted lifetime counter per session across reconnects. Only an exact Sedes-created root has a proved zero baseline; imports begin at their first observed counter with unknown earlier coverage. |
| Grok | Unsupported; no usage is captured. |
| Antigravity | Not applicable: completed native steps supply additive facts; inherited child baselines are excluded when attribution is unproven. |

Codex child capture uses native spawn ancestry under an admitted root binding,
with independent lifetime counters and durable parent/root ownership. Children
are accounting sources, not fork ancestors or fabricated application turns.
Main-agent turn summaries exclude child measurements and child-only gaps.
Session reports include each child's checkpoint once and expose a normalized
main/subagent breakdown. Capture and runtime residency outlive presentation
handles. Durable historical ownership must not imply live monitoring work.
Reconnect recovery uses indexed latest-source eligibility (`active`,
`disconnected`, or `failed`), excluding idle children and roots with no unresolved
children. It only subscribes eligible loaded children, does not read full history,
and ends monitoring for unloaded children while retaining gaps until a new
cumulative snapshot proves recovery. Current native activity may rediscover an
existing child through an exact scoped ownership lookup; idle or source-less
ancestors remain valid ownership metadata without being monitored themselves.
Release only attachments actually acquired by the coordinator in the current
connection generation; never send cleanup for historical registry entries alone.
Codex implements this child lifecycle. Pi's capture is unchanged; Claude retains
its inclusive query-pipeline totals without adding child counters a second time;
Grok remains unsupported.

An observation may carry `attribution`: the effective model and reasoning
effort in force when the evidence was produced, as confirmed by the backend at
capture. Never copy it from desired, draft, or current composer settings, and
never put it into the fact or its revision hash; replayed evidence must stay a
no-op. The timeline applies attribution only to source-timestamped or
continuously observed increments, and a fact-reported model always wins.
Backends that cannot establish a value pass `null`. Audit per backend:

| Backend | Attribution |
| --- | --- |
| Pi SDK | Thinking level from the latest `thinking_level_change` ancestor on the entry's native branch; model and provider stay fact-reported. |
| Pi | Thinking level from the native branch ancestry; model and provider remain fact-reported. |
| Codex | The generation-fenced, provider-confirmed `#model` tuple. Attribution is withheld while a `turn/start` that changes the tuple awaits its receipt, and after one whose delivery outcome is unknown until a new confirmation. Subagent counters carry none. |
| Claude | The effort applied and confirmed before the result arrives, for the confirmed model's `modelUsage` row only; helper and subagent models in the same delta keep none. |
| OpenCode v2 | No inferred attribution on lifetime counters. Surviving assistant/compaction allocations use only the actual native message model; effort and unavailable model metadata remain unknown. |
| Grok | Unsupported; no usage is captured. |
| Antigravity | Native step tokens carry no proven model, provider, cost, or effort attribution. Keep those dimensions unknown and the capture partial. |

Register visible normalized turn stubs with ordinary snapshot/page loading.
Accounting failure must not retry submitted provider work or break an otherwise
valid transcript read. Retained native replay/history may repair evidence; do not
add an accounting sidecar spool or silently scan private rollout logs. Generation-
bound `usage_revision_changed` is a transcript no-op and only a refetch hint for
visible usage views. Never create or wait for an actor solely to publish it.

Provider system prompts and tool declarations remain private even when stored
in the native transcript. Accounting retains bounded normalized measurements and
provenance, not raw transcript, request bodies, credentials, or tool output.

Ordinary user and assistant text is authoritative conversation content. Preserve
it exactly with the message-text contract in history, live deltas, terminal
replacement, and replay; never pass it through tool or display preview clipping.
Each serialized text and complete message item is bounded to 16 MiB, including
JSON escaping and UTF-8 encoding. Backend pages remain bounded to 16 MiB and
normalized pages to 32 MiB, so their metadata and other items also consume the
budget. Unsupported individual message sizes fail explicitly as
`incompatible_protocol`, non-retryably, with a provider-private
`*_message_payload_too_large` code; they must not produce a partial successful
message. Keep this error distinct from an aggregate page-size limit: reducing a
page must not hide an oversized individual message. Live ingestion must invalidate
or fail the retained projection and request resnapshot/recovery, rather than
continue from partially mutated state. Grok retains a sticky recovery failure
and clears its mutable projection and identity state before accepting another
acquisition. Preview/reasoning/tool limits remain independent. This is
implemented by all compiled backends; provider-native acquisition bounds
continue to apply before normalization.

Retained native user messages may contain up to 10,000 content parts, subject to
the same complete-message byte limit and each backend's native structural
bounds. This history guard is independent of composer request limits for
attachments, context excerpts, and Task references. Do not impose the composer's
34-part request bound on history authored in another provider client, or clip
excess native parts into a successful partial message.

This contract belongs to the existing tenant/principal-scoped thread projection
and adds no persisted transcript, provider capability, configuration, or authority.
Client protocol 104 accepts complete message text and the retained-history part
bound, and rejects the old truncated message shape. Update bundled Android and
Electron clients together with the server; older clients fail the protocol
compatibility check rather than applying shapes they cannot validate.

The provider remains authoritative for transcript history. Sedes maintains a
bounded in-memory normalized projection for the active provider generation;
SQLite stores application overlays, identities, bindings, settings, receipts,
and recovery evidence rather than a second canonical transcript.

A backend must define:

- native-to-normalized identity mapping;
- initial snapshot bounds and ordering;
- live-event parsing and correlation;
- duplicate and reconnect behavior;
- unknown or forward-compatible native events;
- generation changes and stale-event rejection; and
- the point at which a normalized turn is complete.

When a provider exposes multiple persistence or observation rails, such as a
model transcript, UI replay updates, terminal notifications, usage telemetry,
or summary indexes, record which rail is authoritative for each normalized
concept and how they correlate. Do not treat replay visibility as model-history
authority or a transient notification as durable completion evidence. Stable
normalized identities must come from durable native identities or a persisted
provider-private identity map, never array position, file offset, prompt index,
or a newly generated stream UUID. Raw offsets are not durable cursors across
append, rewind, compaction, or branch filtering unless the provider proves that
stability. If one cursor envelope can contain multiple semantic records, define
stable identity below the envelope as well.
Do not assume a provider event identifier is unique across a session, process,
or reconnect unless the reviewed runtime proves that scope. Key duplicate and
conflict evidence by the narrow durable native authority that actually owns the
identifier (for example, prompt plus event ID), and include that same scope in
private record identity. Keep an event with no reviewed correlation fail-closed
rather than guessing which prompt or generation owns it.

Browser activity summarization is a shared post-normalization projection, not a
provider protocol or backend history mode. Backends must always produce the
complete normalized item required by execution, lifecycle, history, forks, and
internal consumers. They must not omit native detail based on a browser's
`full` or `summary` selector, and provider-specific identifiers or summary
shapes must not bypass the normalized contract.

When a provider supplies an explicit reasoning summary separately from detailed
reasoning content, preserve its bounded ordered parts as the optional normalized
reasoning summary. Never derive that field from raw reasoning, thinking, or
other provider text. Summary browser projection may retain only those explicit
parts while omitting detailed reasoning content and every operation payload; a
backend without an explicit summary leaves the field absent.

A normalized compaction item marks a provider-proven compaction boundary. Its
optional summary is content authored and retained by the provider for that
boundary, not a Sedes status sentence, compact instructions, or text inferred
from nearby history. A backend whose durable compaction item carries no summary
must omit the field. The browser renders every boundary as a static marker and
offers expansion only when the optional summary is present.

Manual compaction is a scoped, recoverable backend action. A successful command
that had no history to summarize is a settled action, not a compaction boundary:
surface its native explanation without fabricating a marker or incrementing the
compaction count. When a backend dispatches compaction through its native input
channel, keep that command's admission, lifecycle, and result distinct from
ordinary user submissions and their completion consumers. Reconciliation must
use the exact action's retained evidence; a nearby automatic compaction cannot
prove that a manual request ran. Pi, Codex, Claude, and OpenCode implement the
normalized action; Grok and Antigravity intentionally omit it and reject direct
invocation.
Exact terminal evidence may release a native execution fence while the action
receipt remains uncertain. The application owns any bounded late reconciliation
continuation and persists its scoped result without dispatching another effect.
Retained accounting receipts must have bounded sizes and omit provider output;
reclaiming payloads must preserve operation identities that prevent redispatch.

Every new backend-neutral normalized activity kind must receive an explicit
browser-presentation audit disposition. It must either define an
`activityKind`, its fixed client-derived label and count category, and the
status/timestamp fields that survive summary projection, or be classified as a
non-activity boundary that breaks an activity group. Enumerate every omitted
detail field, including error text; a failed status may contribute to the
aggregate without exposing its diagnostic. Apply that disposition consistently
to initial and replacement snapshots, live incrementals, replay and overflow
recovery, older-history pages, targeted seeks, and direct thread snapshots.
Raw-wire tests must prove that unique markers placed in omitted fields are
absent from the serialized summary responses, not merely hidden by the client
renderer.

Initial history and live subscription must form one coherent stream. Events
cannot be lost between snapshot and subscription or applied twice after a
reconnect. Native identifiers and raw payloads must not leak as browser
authority.

At the common older-history boundary, a backend page must satisfy the
normalized page schema and the requested whole-turn limit. An invalid or
over-limit backend page fails that request without adaptive retries. Adaptive
page-size reduction applies only to a valid page that exceeds the remaining
normalized item or byte window; if one valid whole turn still cannot fit, fail
that acquisition retryably instead of publishing an empty page or fabricating
end-of-history. An empty page with another cursor is likewise non-progress,
not authoritative absence.

Normalized item-count ceilings are wide resource-safety guards, not ordinary
turn-duration budgets. They must leave room for each backend's reviewed source-
specific acquisition or compaction bound instead of accidentally becoming the
smaller authority. Serialized backend-page and normalized snapshot/page byte
ceilings remain the effective content bound; raising a count ceiling must not
remove those byte checks or split one native turn to make it fit.

The normalized history contract does not prescribe one provider acquisition
strategy. A backend adapter may retain one complete provider history for an
attachment and serve normalized pages locally, or retain a bounded native
window and reacquire older pages when the provider has a genuinely paged
authority. Choose the simplest truthful provider mechanism; do not repeatedly
invoke a nominal page route that internally rebuilds the complete history, and
do not add native paging solely for cross-backend symmetry. When a provider
reports multiple history modes, branch on that exact closed discriminator
without probing or silent fallback. Migration between provider modes is an
explicit maintenance operation, not a side effect of attach or page loading.

Targeted turn location is a required server-internal history operation, not a
loop over normalized older-history pages. Sedes supplies a pure predicate
that derives application identity from each backend-private turn identity; the
backend enumerates native turn candidates newest first and returns exactly one
whole matched turn without a continuation cursor. It must distinguish an
exhaustive authoritative absence from exhaustion of the caller's explicit
candidate bound, while transient transport, cursor, and generation failures
remain retryable errors. A retained-history backend locates against that one
authoritative acquisition. A genuinely paginated backend enumerates lightweight
native turn shells and hydrates only the matched shell; it must not hydrate
every intervening turn or fall back to repeated normalized page projection.
Completed historical turns remain independently readable while a newer head is
active. The operation shares history-read cancellation and mutation preemption,
and native identities never enter application or browser protocols.

Pi, Claude, and Grok implement targeted location over their retained
provider-private history. Legacy Codex scans its retained native thread, while
paginated Codex follows bounded `thread/turns/list` shell pages and calls the
turn-filtered item route only for a match. The in-memory conformance backend
implements the same contract. No compiled backend uses a persistent locator
index or the generic older-page loop as a fallback.

Projection replacement uses two distinct observation rails. The actor detaches
the active sequenced projection before capturing its replacement, and the
backend buffers or journals the gap for `subscribeFromNext`; a handle must not
require overlapping projection subscribers. The independent raw handle-event
subscription remains attached across that gap so an irreversible
`provider_handle_closed` invalidation is latched synchronously and forces handle
replacement instead of installing a snapshot from a fenced generation. Audit
both rails for every backend and test exclusive-subscriber replacement as well
as closure during an in-flight capture. A backend that can invalidate its
handle during capture must observe the projection abort signal across every
asynchronous establishment wait and settle promptly after cancellation;
checking only at entry is insufficient.

Enforce native history/replay acquisition bounds before retention and projection.
A backend must page at the provider boundary where supported or use an abortable
incremental decoder with per-acquisition frame, byte, event-count, item, and time
bounds. Receiving an unbounded replay and only then synthesizing bounded
normalized pages is not a memory bound. Acquisition overflow may fail that one
history, attach, or replacement request retryably, but it must not fabricate
authoritative absence, become a conversation-lifetime quota, or fence an
otherwise healthy conversation or provider process. Release acquisition-local
replay/live interleave state on success, abort, replacement, or request-local
failure. Normalized history, indexes, and dedupe state must remain proportional
to the current display window and unsettled operations rather than conversation
age. A provider mode whose only authoritative acquisition is one complete
bounded snapshot may retain that provider-private snapshot for the attachment
and page it locally; do not duplicate it into a complete normalized snapshot,
second cache, or persistence mirror.

History paging is request-local read work and must not delay an admitted user
mutation. The conversation actor registers cancellation before enqueueing each
history read and synchronously aborts every queued or in-flight read before a
turn-starting mutation enters its mailbox. A queued read must observe the abort
before provider work; an in-flight backend acquisition must propagate the same
signal through every abortable provider wait and promptly release its
request-local state. This preemption does not reorder mutations: the cancelled
read settles at its existing mailbox position before the already-enqueued
mutation runs.

Initial attach failure is also part of the normalized stream contract. Before
the live marker, runtime acquisition, history projection, replacement capture,
schema validation, encoding, and frame-bound failures must produce one bounded
browser-safe `thread-load-error` SSE event and end that attempt. Native
EventSource cannot inspect non-2xx JSON bodies, so a thread route must not leave
these failures to ordinary HTTP middleware or an opaque reconnect loop.
Provider-private codes and causes stay on the server; only the normalized API
error, retryability, and Sedes request ID cross the boundary. Every compiled
backend must classify invalid authoritative history and an individual normalized
field that cannot satisfy the product contract as non-retryable. Projection
recovery stops early only when a backend proves the same acquisition is futile
with the server-private `BackendError.projectionRecovery: "futile"` marker.
A generic `retryable: false` does not establish that proof. OpenCode marks its
fixed aggregate history budgets and invalid authoritative projections this way;
Pi, Codex, Claude and Grok retain their existing bounded recovery retries.
Disposable request-local buffer overflow and transient transport timeout, overload
or availability failures remain retryable. Fixed retained-history byte, record
or aggregate time limits are terminal for that acquisition. Older-page and
targeted-lookup failures do not fence an otherwise healthy live conversation. Tests must cover both pre-header runtime acquisition and post-header
pre-live projection or encoding failure.

The shared thread route applies a finite deadline to runtime acquisition,
releases an acquisition that resolves after its caller has timed out, and emits
the timeout as retryable normalized evidence. The browser may retry a
classified transient failure only a bounded number of times before requiring
an explicit user retry.

Codex also signals each replacement ready connection on the raw event rail.
For a previously established thread with an outstanding submit or a correlated
running turn, the actor restores observation immediately. Retryable establishment
failures get six further attempts after 1, 2, 5, 10, 20 and 40 seconds, with a
two-minute total deadline including reads and mailbox waits. Success, connection
loss and actor retirement cancel the series. Exhaustion keeps the completion
pending until another reconnect or explicit reopen. Other backends retain
their existing projection recovery policy.

Thread viewing has a 90-second outer runtime-acquisition budget across the
compiled backends. Codex establishment shares one 60-second cancellation
deadline across metadata reads, resume or retained-session attachment,
hydration, and stabilization retries, in both legacy and paginated history
modes. Individual history reads retain their 60-second request budget; each
subsequent paginated bootstrap, older-page acquisition, or detached-head load
also has a 60-second aggregate deadline. Starting another read or stabilization
attempt must not restart the establishment clock. Pi, Claude, and Grok inherit the outer viewing
budget with their existing provider-specific deadlines unchanged. This is a
server-owned request policy, not a persisted thread setting or new capability.
Keep provider read budgets below the outer viewing budget, propagate existing
caller cancellation through the read chain, and release late acquisitions.
Longer viewing budgets must not extend mutation, acknowledgement, control,
discovery, or best-effort live-refresh deadlines.

The control event applies while the response remains writable. A socket close
or initial-write drain timeout cannot carry a second frame behind blocked
bytes; it remains a transport failure handled by EventSource reconnect rather
than server-classified application evidence.

High-rate provider deltas must be coalesced before any expensive history-wide
projection work. A backend may keep a bounded, generation-scoped private live
overlay and project only its dirty item slices, while lifecycle boundaries
continue to run complete authoritative projection. Such an overlay must use
the same item interpretation as full history; fence provider generation and
projection-install epoch; bound accepted and retained bytes, pending items,
and scheduled work; cancel synchronously on terminal state and replacement;
and suppress byte-identical normalized replacements. Terminal provider items
always replace provisional reconstruction. Audit this structurally: ordinary
delta acceptance and flush must not validate, serialize, clone, enumerate, or
project the complete history merely because a downstream event coalescer will
later reduce browser updates.

Native token/chunk boundaries are not semantic history records. Compact
contiguous deltas into the stable normalized block they update while retaining
the provider identities needed for duplicate/conflict detection. Dedupe evidence
is retained state too: canonicalize it to fixed-size fingerprints and bound it
by both entry count and charged identifier/fingerprint bytes, including aliases
for semantically duplicate terminal events. Apply semantic record and byte
limits to the compact block representation rather than repeatedly counting raw
chunk envelopes; otherwise a provider's tokenization becomes an accidental low
conversation-lifetime cap. Live publication may carry accepted deltas, but
authoritative snapshots, replay, history paging, and terminal replacement must
all read the same compact block state and preserve stable turn/item IDs across
different replay chunking.
Release fingerprints and completed records after they leave the current whole-
turn window and no unsettled operation or in-flight page still needs them; a
dedupe watermark must never fail the conversation merely because it is old.

Treat provider notifications that replace a complete semantic collection,
such as a plan, as full replacements of one stable bounded item rather than as
an append-only event list. Preserve the item's first source position and stable
entry identities defined by the normalized contract, while charging only the
latest bounded replacement plus the fixed duplicate evidence required by the
current window. A metadata-free cosmetic cleanup is not durable completion
evidence; ignore only that exact reviewed shape and derive terminal settlement
from the provider's durable turn terminal when the two rails are equivalent.
Live projection, replay, paging, and reopen must converge on the same normalized
item without introducing a provider-specific browser shape.

Metadata reads may themselves emit unchanged provider snapshots. A background
reconciliation consumer must compare the relevant semantic state against its
own last observation, rather than a shared store revision captured after another
publisher may already have updated it. Coalesce genuine changes arriving during
an in-flight check into a retained trailing check; do not let duplicate snapshots
create a read/notification feedback loop. Codex applies this to Goal-triggered
Speed defaults. Pi, Claude, Grok, and OpenCode do not implement this Codex feature.

A provider turn-terminal record establishes final turn status; it is not, by
itself, proof that the provider's event journal or notification queues cannot
later deliver another record for that same native turn. Group delayed records
by the provider's reviewed turn identity and retain them in the terminal turn.
Only a reviewed different-turn boundary closes that grouping. Continue to
reject conflicting duplicate terminals, closed-turn identity recurrence, and
records whose native turn cannot be identified without guessing.

Classify a known notification's bounded routing identity before admitting it to
an asynchronous semantic-handler queue. Frames for an unowned child session or
another resource with no consumer dependency are passive traffic: ignore them
without allocating per-delta work, while retaining structural frame and route
bounds. For owned high-rate traffic, enqueue only bounded incremental work and
apply carrier backpressure at queue watermarks. Tests must cover a legitimate
burst larger than each watermark and prove eventual ordered delivery without
connection teardown, unbounded retention, or full-history work per delta.

Treat provider-reported tool locations and diff paths as bounded display
metadata, not filesystem authority. A provider may report a workspace-relative
path even when its protocol describes an absolute path; that representation
difference must not terminate the session when Sedes does not depend on the
path. Before any later file operation, resolve and canonicalize the value under
the backend's exact workspace and environment authority instead of reusing the
display field as an authorized path.

Interpret provider tool updates as stateful patches keyed by the provider's
reviewed tool-call identity. Omitted fields retain prior state and provider
replacement collections replace rather than append; live deltas and replayed
consolidated state must converge on the same normalized item identity and
meaning. Terminal tool state is monotonic. Conflicting identity reuse, terminal
regression, or an unresolved tool dependency requires authoritative recovery
unless a reviewed provider turn-terminal contract also settles its child tool
activity.

Run state is likewise semantic rather than a direct copy of a provider process,
transport, or input-pump state. Do not clear the normalized active turn,
interrupt target, or Stop availability from a generic idle notification while
the backend's reviewed durable projection still has an in-progress turn. Keep
them latched until the exact reviewed turn-terminal result or recovery evidence
settles that turn; then publish the terminal turn and idle run state in order.
If one refresh observes a whole new turn through completion, publish fresh idle
evidence even when the previous projection was idle, so post-submit gates can
settle without requiring an intermediate running state.
Positive provider admission or execution evidence ahead of transcript
materialization may use normalized `starting`, without inventing a turn ID.
Normal startup is not connection loss or projection recovery; keep its
transitional action gates instead of displaying a recovery state. Without
positive current evidence, unfinished history remains uncertain.
Pending provider input alone is not indefinite execution evidence: bound any
promotion grace period, recheck it without depending on future events, and
never let parked input mask orphaned work or survive terminal evidence as a
new startup. When execution settles after a finite history read, a bounded
terminal confirmation must share that acquisition's resource budget.

Normalize provider titles, text, and errors at the backend boundary. Apply
shared length and payload limits before persistence or broadcast. One malformed
provider item must not turn a bounded page into false evidence that other
conversations are missing.

## Treat mutations as recoverable operations

Any operation that can outlive a request—create, bind, send, fork, settings
change, provider action, interrupt, or discovery reconciliation—needs a stable
operation identity and explicit recovery semantics.

Classify failures as:

- proven not accepted by the provider;
- accepted and correlated to native evidence; or
- unresolved.

Retry a provider mutation only when non-acceptance is proven or the provider
offers a reviewed idempotency contract. Timeouts, disconnects, and malformed
responses do not prove rejection. Preserve unresolved evidence and reconcile by
exact operation correlation; do not guess from nearby timestamps, titles, or
prompt text.

Persist durable Sedes identity and intent before an external side effect when
the operation requires later reconciliation. External synchronization that
follows an accepted SQLite change runs after commit; never hold a database
transaction open across provider RPC.

Receipts are scoped, bounded, and replay the result of the exact accepted
operation. They are not a cross-principal cache and cannot be reused across a
configuration or runtime generation that invalidates their authority. A
resident handle's in-memory replay receipts are a recency cache that a
reattached handle starts without; cap them with `rememberBoundedReceipt`
(`src/server/backends/bounded-receipts.ts`), evicting only settled acceptances
and never an unknown outcome or a Steer still awaiting materialization.

A persistent Codex transport may compact a reconciled receipt only by atomically
moving its bounded deduplication proof onto the existing final application
creation attempt or submission observation. Replays must consult that proof by
exact scope, runtime, operation, and request fingerprint. Pending and uncertain
receipts never expire. Application retention changes must preserve this proof
for every operation that can still be retried. A rejected steer is releasable
only with a normalized no-active-turn or expected-turn-mismatch rejection;
proved-unsent delivery is also releasable. Arbitrary provider errors are not
proof of no effect. This transport handoff is Codex-private; Pi, Claude, and
Grok retain their existing application recovery paths.

Provider features declare an explicit `mutationRevision`; requests use
`expectedMutationRevision`, independently of presentation revision. A feature
may retain its existing revision as mutation authority, but must supply that
choice explicitly. Codex Speed uses desired-tuple revision while activation,
discovery and receipt results change presentation only. Pi, Claude, Grok and
OpenCode do not expose active Speed. Claude permissions and the other Codex
features retain their existing mutation authorities.

Antigravity's `antigravity.mode@1` uses the thread's desired-settings revision
for mutation authority and separate live catalog evidence for available native
modes. It exposes a next-turn preference without claiming effective permission
state or mapping Plan/Auto to shared tool-access settings. Its clear action
preserves the native choice. Every other backend intentionally omits this
provider-specific feature.

Provider actions that change how an existing session launches use quiet-thread
retirement. Hold the maintenance fence through provider residency release and
the revision-checked settings commit. Revalidate queued input and operation
uncertainty before saving. A provider may expose a specific quiet recovery
action on a disconnected thread when it can prove residency release inside the
fence. Antigravity implements this path for `antigravity.permissions@1`.
Pi SDK, native Pi, Codex, Claude, Grok, and OpenCode intentionally omit this
feature and keep their existing controls.

When a start receipt grants per-turn controls, distinguish compatible status
hints from intervening ownership loss. Retain bounded evidence for that pending
request: its original lifetime, generation, and any observed turn identity.
Completion, idle, conflicting identities, malformed control evidence, or a
reroute must remain disqualifying even when a later notification matches the
receipt. A valid active-status hint alone must not discard an exact successful
start. Codex applies this to Speed; Pi, Claude, Grok, and OpenCode intentionally
do not expose that control. History-read observation guards remain independent.

Metadata-only history reads omit turn identities; they do not revoke a known
active target within the same uninterrupted control lifetime. Revalidate that
target from authoritative turn details using the observation fence captured
before acquisition, so completion or conflicting live events during hydration
win over the snapshot. History recovery must never create a Sedes-started Speed
activation. Codex implements this per scoped thread handle; Pi, Claude, Grok,
and OpenCode do not expose active Speed and keep their existing controls.

A saved preference plus a fallible native publication is two effects under one
request identity. Keep the accepted save receipt immutable and use a scoped
child for the native attempt. Replay exact receipts before current capability,
workspace and unrelated-uncertainty write guards, including after asynchronous
preparation. A negative pre-await lookup is provisional. Feature transactions
and bounded dispatch run through the actor mailbox with direct handle access
and application-turn resolution, avoiding recursive enqueue. Do not borrow the
native-effect fence when Stop must remain independent.

Persist remote correlation before sending. Uncertain publication is never
resent; only exact retained outcome evidence may refine it. Keep unresolved
deduplication proof, and move settled Speed transport proof onto its child
receipt during compaction. Client receipt checks retain their original envelope
and scope binding, never substitute fresh revisions, and do not overwrite newer
saved projections with historical results.

Native title synchronization uses the normal registered rename action. For a
provider-assigned conversation, apply the initial application title only after
the exact native identity is durably associated with the creating thread and
before first input. A response proves acceptance; a proved-unsent request may
be attempted later; a sent request with a lost response remains unresolved and
must be reconciled from authoritative native title metadata before any retry.
Client protocol 195 submits Rename with the thread ID in the route and the
mutation ID and new title in the request. The thread mailbox orders fresh
renames. When a reply is lost, check the original mutation ID and title.
A different current native title is ambiguous after an external edit.
Only definitive evidence that the original write never applied permits another
native dispatch. Check a completed receipt before validating the current binding,
including a local draft that became bound after the rename. Persist the title
and advance the thread revision once provider acceptance is proved. Unrelated
revision changes during editing, dispatch or recovery must allow the rename
to finish. Native titles, operation caches, and reconciliation reads remain bound
to the exact tenant,
principal, backend, target, environment, workspace, and conversation. Do not
project provider rename payloads or native identifiers into browser contracts.
When the provider title bound is narrower than the normalized application
title, define one deterministic safe native projection, retain the full
application title locally, and reconcile against that projection. Never let a
valid application title wedge first-send creation merely because the provider
accepts fewer characters.

Agent-initiated renames use the same mailbox and receipts as browser renames.
Recheck the target against the agent's admitted scope inside the mailbox,
including before returning a retained receipt or dispatching a native write.
An agent retry carries the caller's original mutation ID, target and title.

Application-owned rename is an explicit action-persistence capability, separate
from a native backend rename action. Validate the normalized title and exact
scope, target and backing state. Atomically persist the title, its discovery
override marker and accepted operation receipt. Replay the same receipt without
provider calls, and reject mutation-ID collisions. Rediscovery must preserve a
local override while continuing to update availability and activity. Antigravity
implements this for both local and sidecar targets. Pi SDK, Pi, Codex, Claude,
Grok and OpenCode retain their existing native rename paths and do not advertise
application-owned rename. The browser continues to use normalized `rename`.

Claude also uses the discovery override for explicit Sedes renames. A draft
rename records it with the local title. A bound rename records it with the
title once the SDK rename succeeds or reconciliation proves acceptance.
Discovery continues to import native titles for Claude threads without an override.

## Discovery and pagination

Discovery is bounded by provider namespace, workspace, backend instance,
environment, tenant, principal, and generation. Only an exhaustive terminal
scan can prove that a previously known conversation is missing. Bounded-recent
or interrupted scans may add and refresh records but may not reconcile unseen
records away.

When multiple adapters or instances can read the same native store, discovery
must suppress conversations already bound or reserved across that shared store,
not only within the current backend instance. Resolve physical store identity
on its storage host, scope claims to the authenticated tenant, principal and
environment, and check them atomically with import. Reserve before native
publication; retain abandoned child reservations after application-row removal.
Pi SDK and native Pi implement these shared claims while preserving per-session
writer concurrency. Codex, Claude, Grok and OpenCode retain their separate native
namespaces and existing instance ownership checks.

Rediscovery that only refreshes the reconciliation timestamp must preserve the
application thread revision. Changes to the effective title, availability, or
last activity advance that revision and publish to both the application summary
and any retained thread stream. If discovery overlaps initial thread snapshot
composition, refresh the application overlay before granting stream authority;
do not attach a dormant provider or make discovery wait for provider startup.
All compiled backends use this shared, principal-scoped inventory and
publication boundary; their private discovery protocols remain unchanged.

Thread search uses the same Sedes inventory and published summary overlay for
Pi SDK, native Pi, Codex, Claude, Grok, OpenCode, and Antigravity. Candidates are
scoped before paging, and results identify exact application turns. Opening a
summary match uses the backend's existing normalized history seek.

Backends must honor the discovery abort signal. Provider operations that cannot
actually be cancelled remain owned and awaited during shutdown.

When native stable pagination is unavailable, a backend may synthesize it from
one bounded enumeration. The ephemeral snapshot and its cursors must be:

- scope- and generation-bound;
- opaque, sequential, single-use, and expiring;
- limited by item count and projected bytes; and
- removed on completion and runtime shutdown.

A continuation never re-enumerates a changing namespace behind the same cursor.
Bind a continuation to stable caller, policy, environment, resource, and
generation authority. Do not bind it to the complete invocation input digest
when the continuation request necessarily changes that input by adding the
cursor itself.

## Interactions, input, and interruption

A backend opting into [delegated worker requests](blocking-interactions.md#delegated-responses)
must prove the originating turn, preserve the complete request and map both
one-time permission outcomes explicitly. Treat late or contradictory evidence,
replays with changed content, nested agents, additional permissions, secret
fields and turn cancellation as separate test cases. Never infer delegation
from UI action roles, destructive flags, current activity or text in a message.
Omitting delegation evidence keeps response authority with the human.

Background work is a separate, thread- and runtime-generation-owned observation
from main-turn readiness. The optional normalized `backgroundActivity` snapshot
and `background_activity_changed` event carry bounded category counts and a
display description. Absence explicitly means this observation is unsupported;
`unknown` means the supporting backend lacks authoritative current inventory.
Only a known empty inventory proves no observed work remains. Snapshot replacement
must replace this observation, and browser disconnection must suppress claims
that a retained count is current. Neither historical launch rows nor main-turn
completion establish background liveness. Every handle declares
`automaticEviction`: `requires_quiescence` keeps outstanding or unknown activity
as an automatic-retirement blocker; `client_detach` allows an idle presentation
to detach while its independently owned native runtime remains resident.
Pi SDK, Codex, Claude and Grok require quiescence. Native Pi and OpenCode use
`client_detach` for their independently owned runtimes. Automatic retirement uses
`canAutomaticallyEvict`; policy changes and other maintenance still
use strict `canEvict` and reject outstanding or unknown work. Archive normally
uses the same proof, but a backend may separately authorize archive retirement
when historical outcome uncertainty is the only blocker and current execution
is authoritatively quiescent. This scoped, generation-bound observation must
not settle a historical turn or authorize input. Archive preview and retirement
must agree; provider residency release rechecks current work inside the
maintenance fence before the inventory commit. Pending input and interactions,
active children or shells, unresolved delivery, failed reads and identity loss
remain blockers. OpenCode implements this exception for incomplete native
history. Pi SDK, native Pi, Codex, Claude and Grok do not opt in and keep their
existing strict retirement behavior. Neither mode
changes Send, Queue or main-turn Stop. Pending interactions, active foreground
work, control borrowers, unresolved cleanup and failed projection recovery
continue to block the relevant owner retirement. Client-only automatic disposal
detaches the interaction binding without sending provider cancellations.
When a provider clears its live inventory before delivering the terminal
bookend, its handle's `retirementBlocked` observation keeps cleanup from
destroying the unsettled outcome. This private lifecycle hold does not invent
visible running work and clears after either supported terminal bookend has
been consumed. Inventory membership must never be used to pair native edge
identities when the provider does not guarantee that correlation; hold only
observed top-level launches for which the backend can persist an outcome.
Send and queue dispatch use the actor's `authoritativelySettled` main-turn
observation; `canEvict` is exclusively a cleanup-safety check. A thread may
accept a new ordinary message while its background work or notifications still
prevent retirement.

Direct-input and automatic-listen activity authority comes from the scoped
`ConversationActorManager` owner, independently of the thread-view runtime
coordinator. Observe only cached, current execution actors and never attach,
hydrate, or recover a provider merely to answer an input-context read. Publish
actor activity transitions even without an open view so a return to an earlier
state cannot reuse an old activity token. Closing, maintenance, eviction,
read-only history, and failed projection recovery provide no current authority.
An in-place replacement snapshot under the same owner, such as recovery from a
rejected event, coalescer overflow, or a backend window trim, is pending rather
than lost authority. Derive the activity token from the owner generation and
semantic facts (authority, run state, settlement, source turn and status, and
blocking interactions), never from the projection generation, so an equivalent
replacement keeps the token. An input-context read during a replacement waits a
bounded time for its outcome without attaching or calling the provider, then
reports current authority only if the replacement succeeded. A failed
replacement, and recovery after one, is loss of authority.
Compose automatic-listen readiness with current durable availability, pending
input/recovery, cached presentation settings, and normalized blocking
interactions. This shared contract applies to all seven backends; steering still
uses each backend's declared target and delivery capabilities.

Automatic turn speech uses a separate durable, scoped `userInputRevision`.
Advance it only for fresh user-written composer, direct-input, and nonblocking
question-response admission, including first sends, within the admission
transaction. Preserve a queued row's classification on retry; replay, retry,
restore, cancellation, agent/Tool-client input, callbacks, automation, forks,
and lifecycle changes do not advance it. Capture the revision and queued-user
supersession synchronously at the normalized response event, before delayed
observers, and retain the first completion capture with its audience watermark.
Use the response's complete correlation set to distinguish pending or
unassociated user Steers from Steers already associated with that response.
Supersession suppresses voice only and retires that source turn's deferred
client actions. Keep script delivery independent. The wire revision is required
for turn notices even when automatic-listen authority is absent; their optional
recognition target must name the same source thread. Native validates it before
playback and automatic microphone startup while retaining activity-token
readiness. All compiled backends implement this through the shared
application admission and actor-observation paths. Pi/Codex use turn Steer,
Claude/OpenCode use conversation Steer, and Grok keeps shared Submit/Queue with
Steer unsupported. No provider-native correlation escapes into browser DTOs.

The required input-context `threadTitle` is current principal-scoped display
text from the application title overlay, normalized by the same
`boundDisplayText` projection as thread summaries. Preserve its empty-text
semantics; clients apply their own untitled presentation. Read it again after
any awaited cached policy or runtime-replacement read so a rename returns the
current title. Titles and ordinary thread revisions are not input-activity
facts: a rename alone must preserve the activity token and capture eligibility.
All compiled backends implement this through the shared scoped
application projection, without provider attachment or title lookup. This
required field advances the browser/client protocol to 148; missing titles are
not a compatible input-context shape.

Client protocol 212 replaces the manual eligibility flag with the required
normalized `manualListenStatus`. Only `ready` grants local permission to
capture **new input**. Automatic notification follow-up readiness remains
independent. Neither status promises provider acceptance. Recompose cached presentation and
current durable thread, workspace, project, environment, and target policy
without provider attachment, health calls, or catalog refresh. An enabled,
registered target with writable presentation and valid required settings may
permit capture for an unbound or dormant thread; `authority` still truthfully
reports `unbound` or `unavailable`. A retained runtime must support Submit and
be settled or able to admit Queue while running/waiting. An absent current
observation is not evidence of dormancy: only the scoped manager's explicit
`isInputRuntimeDormant` check permits unattached input. Report `initializing`
for observable execution startup on the same scoped thread with otherwise
writable policy. This also covers an authoritative Submit-capable owner
starting or stopping a turn or awaiting settlement. When only the runtime
changes during the cached policy read, require a fresh check if both states
permit input or initialization. A change to durable policy or the user input
revision during the read blocks the attempt. Maintenance, retirement, history-only
access, eviction and retained cleanup failures remain `unavailable`. Publish
maintenance entry and exit, including retained rejection, even without an
actor entry so an entire maintenance interval cannot preserve an earlier
dormant activity token. Share the ordinary
Submit/Queue capability predicates and direct-input transition checks; refuse
archived, snoozed, removed, unavailable, read-only, unsupported, transitional,
recovery-blocked, or full-queue targets. A legacy draft Steer awaiting
materialization blocks new input; queued Steers awaiting materialization do not
invent that exclusive barrier. Ordinary input admission revalidates all policy
and runtime authority before accepting the recording.

All compiled backends implement this shared capture preflight.
All support application Queue wherever their current normalized Submit
capability is present. Claude's capability remains conditional on its current
submission readiness; Grok requires no native Steer to support Queue. A known
runtime without Submit is unsupported, and read-only history never grants
input permission. Historical replay must request this fresh manual context,
then recheck its fresh activity token and eligibility after the start cue;
the replay's original turn or activity token grants no new-input authority.
Notification-driven listening keeps its existing automatic readiness and
original activity-target checks. Both clients require an explicit status in
every input context.

Application thread summaries project this observation as optional
`backgroundWork` category counts, without descriptions or provider identities.
This is volatile thread/runtime-generation state delivered through the existing
tenant/principal-scoped application stream; it adds no configuration, durable
state, controls, or provider side effects. Only a loaded, current runtime with
known positive inventory may contribute counts. Unknown, disconnected,
reconciling, unavailable, closed, retiring, or failed-projection-recovery runtimes
contribute no live claim; an authoritative replacement can restore the observation.
Full snapshots and thread upserts must agree, without attaching dormant
conversations. Publish inventory changes independently of main-turn state,
including runtime establishment and retirement, and fence obsolete generations.
The browser must also suppress retained counts while its application stream is
not current. Absence of sidebar counts is not evidence authorizing retirement;
the existing conservative background-activity eviction checks remain authoritative.
REST-only descendant pages do not contribute volatile counts: those cached rows
are outside the bounded application's live inventory. Once a thread is in that
inventory, its authoritative application summary supplies the observation.

Sidebar and peek presentation preserve failure and interaction priority, then
main-turn activity, unseen completion, active subagents, and remaining commands
or other tasks. One glyph represents the winning tier; completion acknowledgment
reveals lower-priority ongoing work. Shared count labels retain the categories.
This shared projection applies to all seven compiled backends. Claude supplies
native subagent/command inventory; OpenCode supplies observed child sessions
and session-attributed native shells. Codex, Pi SDK, Pi, and Grok intentionally
contribute no counts.

Claude implements this observation from native inventory events in local and
persistent runtimes. Codex keeps its existing collaboration interactions but
intentionally omits this inventory: individual tool results cannot reconcile
all child work across reconnect. Pi and Grok intentionally omit it as well.
The shared UI keys off observation support, never provider names. Provider-native
task identities and lifecycle interpretation remain private; terminal bookends
may use scoped durable receipts for history presentation, but those receipts
never restore live work or produce another main-turn completion. Native forks
copy lifecycle receipts only for main-thread tool calls in the retained prefix,
under the authenticated owner and exact child thread/session identity.
Preserve provider-authored message provenance across live, worker, persistent,
and history paths when it determines transcript presentation. A user-role
transport record is not by itself proof of human input. Internal task bookends
may establish an assistant continuation boundary without becoming a visible
user message, submission receipt, prompt ordinal, or empty running turn. Never
hide user text merely because it resembles a provider notification envelope.

Decision prompts and bounded questionnaires use the normalized interaction
contract described in [Blocking interactions](blocking-interactions.md).
Primitive provider prompts do not become questionnaires by inspecting their
labels or option order.

Each backend advertises supported interaction kinds independently. It must
cover open, response, provider resolution, stale generation, reconnect, user
interrupt, and shutdown. Browser-generated nested response IDs are opaque
correlation values, not provider authority. Sensitive answers remain ephemeral
unless a separately reviewed contract says otherwise.

Transport completion of an interaction response is distinct from provider
confirmation. Releasing a forwarded request must not abort an already submitted
response that still awaits its provider acknowledgment. Test that boundary
through the real transport with confirmation delayed, including disconnect,
timeout, and unanswered-request expiry. Codex's persistent runtime uses
`server_request_settled` for forwarding cleanup and `serverRequest/resolved`
for provider confirmation; other backends retain their own private completion
semantics.

Pending interactions, application run state, and response capabilities must
converge at the same publication boundary. A provider's active/running event
must not overwrite an application waiting state while an interaction remains
pending. Interaction open, resolution, capability refresh, and reconnect
checkpoints must all agree; test producer output through the real client
authority reducer rather than only constructing matching fixtures. This shared
rule applies to provider interactions across Pi SDK, native Pi, Codex, Claude, OpenCode, and
Antigravity. Grok intentionally has no provider blocking-interaction capability.

Optional invocation context belongs to the exact thread-scoped pending
interaction and is read-only presentation, never response or execution
authority. Codex derives it from the request's explicit tool-approval metadata;
the browser receives only bounded, redacted normalized values. Never correlate
an approval to the latest transcript tool or parse its title to infer arguments.
Missing metadata means absent context. Pi and Grok intentionally omit this
context; Claude retains its existing bounded decision details. Keep invocation
parameters separate from editable response content for every generic renderer.

An interaction option that persists a provider rule or preference is also a
policy mutation at its actual installation, principal, workspace, or thread
scope. Model that side effect, confirmation, receipt, recovery, precedence, and
transfer behavior separately. If the broader mutation is not reviewed, omit
the persistent option even when the provider offers it.

Provider safety hints are part of pending interaction authority. Preserve them
through private transport and reattachment: a default-deny request must not gain
an approval shortcut, and a suppressed reusable grant must be rejected by the
server even if a caller forges its action ID. Descriptive tool provenance does
not authorize execution. Verify both normalized presentation and provider response.

Classify every provider-side queue, pending interaction, approval gate, usage
accumulator, and active-mode observation as durable, replayable, or
generation-volatile. Provider loss closes volatile interactions and invalidates
volatile observations; do not recreate them from nearby transcript events or
resurrect provider-private queue entries after restart. Restore a pending gate
only from exact durable provider evidence. If a metric resets across provider
generations, expose a discontinuity or absence rather than zero or a falsely
cumulative value.

Send, steer, queue, and interrupt must correlate to the exact Sedes thread
and active normalized operation. An interrupt must not cancel an adjacent or
newly started provider turn. Queue dispatch observes durable ordering and
readiness barriers; backend adapters do not invent a parallel queue.

Application completion consumers must bind to one exact authenticated target
operation and consume the backend-neutral authoritative completion rail. The
completion observation records the normalized application turn, terminal
outcome, and one immutable bounded assistant-result snapshot before any
consumer side effect. Consumers register and materialize durable obligations
idempotently; they must not infer completion from queue disappearance, browser
presence, text equality, provider-native identifiers, or a later thread turn.

Repeated completion observations may enrich missing evidence or retry pending
consumer work. An unchanged observation must not rewrite identical stored
facts or publish unchanged thread/application state, but its existing identity
alone cannot suppress queue dispatch, uncertain-operation reconciliation,
automation settlement, late callbacks or failed publication retries. Test both
the resulting state and the number of publications and authoritative captures.
This common rail supports current attention state and thread-completion
callbacks, passive external notifications, and automation run history. A
consumer does not add provider callbacks, provider-name branches, or a second
completion state machine. Adding this rail does not itself expose a generic
HTTP hook.

Automation run history settles the turn an automation run started from the
observation for the run's dispatch operation on its result thread (the fork
child, else the anchor). It records the application turn ID and terminal
outcome once, and fills in the backend turn's own start and end when a later
observation reports them; it never uses observation time as a duration and
drops an end before the start. It is idempotent across snapshot replays and skips
force-reset runs. It never changes the recorded delivery state or rearms a
schedule. Failed settlement restores attention if the user had dismissed the
earlier delivery notice; replay must preserve acknowledgement of the failure.
An interrupted turn, whether stopped by the user or otherwise, is neutral: it
keeps that dismissal, needs no attention, and leaves a parked anchor parked. A
scheduled one-shot whose turn succeeded or was interrupted is retired once no
run leaves a result notice to dismiss and no unresolved problem or in-flight
turn remains.
Retain its internal records and threads. Dismissals name the observed outcome so
a delayed request cannot acknowledge a newer failure. At startup it settles runs
whose observation committed while no observer was bound and reconciles eligible
retirement from retained history. Pi SDK, native Pi, Codex, Claude, OpenCode,
and Antigravity consume this
same normalized lifecycle; Grok continues to reject automation admission.

Passive external notifications consume finalized observations on this same rail,
including enrichment after recovery first records an incomplete observation.
All compiled backends use this normalized path; none adds a private
notification callback or exposes provider identifiers in a script payload.
Each authoritative publication carries required `live` or `recovered`
provenance. Initial history and replacement actors publish recovered completion;
an existing actor can recognize a newly terminal live event or an in-place
active-to-terminal change while observation remains continuous. Sequence gaps
fence new live classification until a fresh baseline
covers the gap, including gaps arriving during baseline capture. Coherent
projection refreshes retain live transition detection. Repeated terminal
metadata must not create a fresh live transition. The actor retains a bounded
identity/evidence map so delayed submission acceptance can reuse the original
live observation without making all later snapshot completions live. Providers
delivering retained events mark recovered terminal evidence, including affected
turn IDs on replacement projections; recovered evidence must survive projection
retry. These annotations are server-private and never enter browser events.
Pi and Grok do not recover a lost provider stream inside a handle. Codex and
OpenCode declare that loss with `sequence_gap`; Claude marks retained messages
per turn because its carrier can reconnect inside the same live handle. Claude
also marks a received message recovered when its application was still queued
when that carrier was lost. This deliberately favors missing an automatic
announcement over applying old queued output as fresh after reconnect; durable
completion processing remains unchanged.
Unmarked events do not by themselves establish live provenance. Journal overflow
is a coherent refresh; an explicit resnapshot reason takes precedence over the
sequence number of the resnapshot notice.

Provenance limits automatic voice only. Recovery still commits authoritative
completion, settles queues and automation, freezes replies, and invokes
configured scripts. Notification consumption remains shared and precedes the
voice gate, so a recovered event is not spoken if a duplicate later arrives
live. Completion voice uses only current same-principal application streams
that subscribed before the first live completion observation. A captured
subscriber sequence watermark survives delayed acceptance and excludes streams
joining during observer or settlement waits. Voice never persists or replays
offline notices. Do not infer freshness from an event
timestamp or add a voice age cutoff. Explicit reply playback remains available.

Native notification subscriptions use ordinary principal authentication and a
stream UUID independently of client-control registration. Admit at most 128
identified streams per principal before sending headers; ordinary inventory
subscriptions retain their existing behavior. Publication results contain only
UUIDs of streams that actually received the notice, never control tokens or
subscriber sequences. Settlement carries the reply event and all delivered
native stream UUIDs, or null and an empty array. A client waits for matching
local playback or its own current stream's unseen event, never for another
stream's delivery. Healthy SSE and its audience survive control retries;
notification loss or an invalid native frame releases undeliverable playback
waits, while control-connection loss still retires pending commands. Benign
notification drops release the barrier. Failed, interrupted, and superseded
source turns send explicit
`turn_cancelled` commands for their accepted client-action IDs. Clients retire
those exact actions and release any reserved listening slot; server-only
deletion would leave the client waiting until expiry.
An aborted or timed-out deferred request needs an exact-ID cancellation if its
acceptance arrives late. Retain at most 128 retired IDs per client for five
minutes so bounded request cleanup also retires orphan client reservations.

Successful-turn notifications may opt into a separate immutable classified
assistant-result snapshot captured alongside the callback aggregate. Keep the
aggregate callback contract unchanged. Backend assistant items may carry
server-only `responsePhase` (`provisional`, `partial`, `final`, `unclassified`); omitted
phase means no evidence, not final. Strip this field at browser projection.
Classify all text blocks of one native message together. Codex preserves native
phase labels (`commentary` → `provisional`, `partial_answer` → `partial`,
`final_answer` → `final`); Pi uses settled native assistant-message evidence; Claude uses
native message groups and terminal evidence/receipts. Grok intentionally remains
unclassified because ACP chunks do not establish a final-message boundary.
OpenCode classifies completed tool-call messages as provisional while active;
final selection waits for native idle settlement: a successful
period's last assistant after any input/control boundary is final only with a
completed timestamp, `finish: "stop"`, no error/retry, and no local or unfinished
tools. Completed provider-hosted tools (`executed: true`) may accompany that
answer. Completed error-free, retry-free `tool-calls` messages with actual
settled tools are provisional; ambiguous messages remain unclassified. Apply
each native message's phase before bounding, event publication and cache reuse;
include that phase in per-message cache identity. Later ambiguous messages must
not promote an earlier answer; native provider pauses (`rawFinish: "pause_turn"`)
remain unclassified even with a normalized stop. Existing frozen completion
observations are not rewritten. Across all compiled backends, re-observing the
same completion identity, turn, outcome and aggregate reply preserves its
original classification, including unavailable classification, and continues
normal replay follow-ups; differing primary completion evidence still conflicts.
Only Codex currently emits
`partial`: stable substantive answer content while work may continue. Pi and
Claude retain their existing provisional/final/unclassified dispositions; Grok
and OpenCode do not manufacture partial evidence. A partial message is neither
a user question nor terminal turn evidence.

A live handle declares which assistant phases it can identify at the native item
start through `liveSpeechStarts`. Codex certifies `item/started` for the exact
`agentMessage` with `phase: "final_answer"` or `phase: "commentary"`, setting
`liveSpeechStart` to the corresponding normalized phase. The actor captures the
projected application turn, item, and accepted input correlations synchronously.
The manager freezes voice recipients before waiting for preceding submission
observers. Every qualifying provisional item can own its own progress publication.
Only the first final item can own the turn's completion publication. Rewrites stop
further offers for that item. A qualified completed progress item hands its
opening to ordinary progress delivery under the same durable application item ID.
Progress and partial-answer notification keys use the projector's durable item
identity across refreshes. A temporary loss of early authority stops speech
offers while preserving the later ordinary decision for that item. A
definitively skipped publication settles that opening even when the turn ends
while submission admission is pending. Completed items, baseline items, replay,
late phase labels, partial answers and passive history handles use ordinary
notifications. Other backends may enable either phase when their live handle has
the same explicit start, stable item identity and cumulative source text.

A provider can confirm one turn before it knows whether the thread is idle.
Publish any corrected items before the turn completion. If the actor receives
a contiguous live success for the same turn, item, and accepted input, a later
projection gap stops new speech offers and lets the queued completion reconcile
the opening already playing. Expiration of the provider connection follows the
same ordering. A gap before that terminal revokes the opening. User interruption,
policy withdrawal, replacement of a live control, and loss of the actor's
ownership still retire early playback. Controls that require an idle thread
continue to wait for evidence of thread-wide settlement.

Live progress is a separate, passive observation of an already projected,
completed provisional or partial assistant item on an active Sedes-accepted turn. Providers
must attach `liveProgress: true` to the qualifying live `item_completed` or
`item_updated` event; phase plus a running turn alone is insufficient evidence.
Codex qualifies native commentary or partial-answer completion, Pi qualifies a native assistant
message-end that contains a tool call and stopped for tool use (`toolUse`), and
Claude qualifies a live tool-use message group, including earlier closed text
reclassified by a later block of that same group. OpenCode qualifies a fresh
same-session `session.step.ended` with `finish: "tool-calls"` and a matching
completed, error-free, retry-free provisional message with settled tools.
Its exact step provenance survives only the finite incremental read it
belongs to; baseline/recovery cuts discard it. Publish the annotation after
turn correlations and running ownership, including when earlier tool events
already projected the completed text. A message that ends aborted
or errored is not progress even when it contains a tool call, because its tools
never run. Grok intentionally does not produce live progress.
History, snapshots, terminal retrospective classification, reasoning, tool
output, and provider-only turns never create progress. The annotation is
server-private and does not enter normalized browser items or sidecar native
protocols. The actor emits only after successful projection, and the observer
requires a principal-scoped accepted submission correlation. Deduplicate by the
stable normalized thread, turn, and item identity; no text matching or partial
delta notification is allowed.
An annotation on an unchanged completed assistant item retains its public revision;
server-only evidence must not manufacture a terminal browser item update.

Live commentary emits `turn.progress` with `progress.phase: "provisional"`;
live partial answers emit `turn.partial` with `progress.phase: "partial"`.
Each event has independent Script and Voice controls; neither can start recognition.
Partial delivery defaults to Script off and Voice none, for fresh settings and
existing settings upgraded by migration 139. That migration preserves prior
selections and consumption while advancing policy revision and generation.
Only authoritative terminal turn evidence triggers completion callbacks and
notifications, independently of message phase.

The authoritative completion transaction freezes the four nullable sections.
Migration 138 adds `partial: null` to existing classifications without changing
their previously frozen text or filling unavailable classifications.
Historical rows with unavailable classification remain unavailable on replay;
never re-read a mutable transcript at notification dispatch or change an already
finalized snapshot. Classification is principal/thread-owned completion data;
the existing principal notification preference controls delivery only. Preserve
wrong-scope denial, event eligibility, generation fencing, and disabled-path
avoidance of result copying. Partition before bounding with one 16 KiB text
budget. A nonblank final gets first priority, followed by partial, provisional,
and unclassified text. Without a nonblank final, reserve space for unclassified
answers before partial and provisional updates. A section containing only
Unicode separators, controls or format characters is blank. Preserve it when
it fits and use empty text without a truncation notice when it exceeds the
remaining budget. The serialized
64 KiB notification limit can further shorten sections or omit the result
without dropping otherwise valid metadata; live progress text is shortened the
same way rather than dropped. When no enabled recipient-thread route, script or voice subscriber can deliver an event, skip payload construction and result copying. Voice context is needed only for voice delivery. Notification version 6 carries these
selected sections, omitting unselected keys; scripts must not accept obsolete
shapes as aliases. The principal-owned `assistantResultPhases` selection defaults
to final and unclassified on new settings and shares notification revision/generation fencing. It is the sole
response-inclusion control; no separate master boolean is accepted. Filtering
precedes response copying: unselected sections must not be read or cloned. An
empty phase selection produces metadata-only delivery.

Agent-requested voice replay reads one ended turn's frozen sections through
`GET /api/threads/:threadId/turns/:turnId/reply-speech`, which returns
`{ assistantResult }`. The route derives tenant and principal scope, returns
404 for an unknown or wrong-scope thread, sends `Cache-Control: no-store`, and
never attaches a runtime or consumes a notification event. Among a turn's
observations, including steers, the latest accepted one with a classification
wins. The phase selection and 64 KiB fit are the ones a `turn.completed` payload
uses, through the shared `selectAssistantResult`; never copy them. When the
selected sections have no non-blank text, including under an empty phase
selection or for a turn finished before classification existed, the route
returns the turn's stored whole reply (every assistant message joined and
bounded at completion, from the latest accepted observation) as
`{ unclassified }`, fitted the same way. `null` means Sedes
stored no non-blank reply text for the turn, including an unknown turn ID or a
turn Sedes did not submit. `client.replay_turn` reads through the same
`TurnReplySpeechService.select`, fitting beside its command envelope. Without a
turn ID it first takes the thread's most recent ended turn with a stored reply
from completion observations, ordered by completion time then acceptance,
skipping turns that ended without reply text; a running turn has no finalized
observation and is never chosen.
Notification enablement, delivery, and silence do not apply. The read is
application-owned and identical for every backend: it needs no provider code
and returns whatever sections that backend's completion froze.

Inventory wake and reply attention are independent. A replay of a completion
already observed before `snoozed_at` leaves the current snooze in place. For a
successful completion, an acceptance before the snooze also leaves it in place
and still records the reply's attention. Failure, interruption, and a newly
opened blocking interaction can wake the thread. A pending blocking interaction
must be resolved before the thread can be snoozed.
The deadline wake follows the existing inventory scheduler. This rule uses
shared application records for Pi SDK, native Pi, Codex, Claude, Grok,
OpenCode, and Antigravity.

Notification event consumption is deduplicated per principal and normalized
thread/turn, separately from UI attention acknowledgment. Wake hooks consume
committed snooze deadline transitions; automation-start hooks require actual
input acceptance after any pre-check. Transport errors and uncertain operations
must not masquerade as terminal failures.

Interaction notifications observe first acceptance of a normalized pending
provider request in the shared interaction broker.
`decision` and `confirmation` produce `approval.requested`; `choice`, `text_input`,
`editor`, and `questionnaire` produce `input.requested`. Never infer the category
from provider names, display labels, or option text. Pending-dialog publication,
reconnect replay, answers, and resolution are not notification sources. Emit only
application-owned request identity/kind and thread/workspace context; exclude
prompt text, commands, options, answers, and secrets. The hook is independent of
browser presence and failure must not interfere with interaction acceptance.
Pi SDK, native Pi, Codex, Claude, OpenCode, and Antigravity use their normalized
interaction paths. Grok has
no provider blocking-interaction surface and does not synthesize one; shared
application decisions remain eligible. Nonblocking questions are excluded from
these blocking-interaction notifications.

Nonblocking questions use the typed, bounded assistant-item
`nonblockingQuestions` facet and an explicit backend capability. Provider-native
validation and stable identity remain inside the backend. The application owns
principal/thread-scoped durable pending requests and resolved source identities;
only newly observed live items create requests. History hydration must not
reopen old questions or create a notification backlog. Ordinary later messages
and terminal turns do not resolve these requests. A pending batch retains stable
original question indices. Responses supply answer indices and text; the server
validates these against the stored pending request and generates labeled ordinary
user text from authoritative titles. Answer admission and partial resolution
share a transaction and revision check, leaving unanswered siblings pending and
preserving the composer draft. Dismissing resolves the remaining questions
silently. Neither action answers a blocking provider request.

Inline question resolution presentation uses application-owned per-index evidence,
recorded atomically with reply admission or dismissal. Null historical payloads
are not evidence of dismissal: remembered, skipped, and legacy entries remain
unknown. The principal/thread-scoped status lookup accepts at most 100 normalized
source item identities per request and returns only those entries; do not append
an unbounded ledger of resolved identities to question events or snapshots.
This mechanism is backend-neutral: Codex supplies the normalized facet; Pi SDK,
native Pi, Claude, Grok, OpenCode, and Antigravity declare nonblocking questions
unsupported.

Application summaries expose only the count of unanswered questions, aggregated
from principal/thread-scoped durable requests. Creation, partial answers, and
dismissal publish this summary independently of a browser's thread subscription.
Archive impact includes pending counts for the root and descendants so every
archive entry point can show the same confirmation. Archiving preserves pending
requests. These application-owned rules apply across all compiled backends;
they require no new provider operation or inferred capability.

Replies use the shared delivery gateway to resolve steering, idle submission,
or queued delivery. A steer admitted outside the composer must use the same
active-turn dispatch scheduling as a composer steer, without waiting behind
the submission it is meant to steer. Return the durable admission identity and
delivery state so immediate browser feedback can reconcile with queue/history
events without duplicates or fabricated delivery success.

Question-response provenance is a closed `question_response` delivery origin,
owned by the principal/thread and retained in the immutable delivery snapshot.
The queue must preserve it across retries and recovery. History rendering restores
it only through the existing authenticated delivery-operation correlation, never
by guessing from a text prefix or trusting a provider-selected origin. It retains
the request/source identity and answered question/answer pairs after pending data
is removed. The provider receives ordinary labeled text; Sedes retains styling
metadata. Existing provider support for authenticated delivery snapshots carries
this origin without inventing a provider-specific answer operation.

A newly committed question batch produces `question.requested` through the
shared notification observer, independent of browser presence. Use only the
application request ID, count, and generic thread/workspace context. Exclude
question text, options, and answers. Replay, history, send, and dismissal do not
notify. Every compiled backend must explicitly advertise supported or unsupported
nonblocking questions; never infer this workflow from assistant prose.

Unlike durable thread callbacks, passive script hooks intentionally provide no
delivery guarantee, retries, outbox, or receipts. Only configuration, silence,
and bounded event-consumption markers persist. Installation-owned process
execution policy runs scripts on the server irrespective of thread topology;
principal-owned settings choose events and a local executable. Observer failure
must never interrupt conversation, inventory, or automation lifecycle work.

Send to thread uses ordinary application lifecycle events and the shared recipient admission path on every backend. Read exact normalized ended turns, including bounded failure metadata. A provider’s phase classification stays inside the adapter. Never infer consumed Steer input from text similarity or turn timing. When the backend cannot prove consumption, use Queue for server-chosen delivery. Route provenance must survive retry and suppress recursive routing even after the recipient setting changes.

For Pi SDK, native Pi, Codex, Claude, Grok, OpenCode and Antigravity, apply
the principal’s per-event `sendToThreadMainOnly` filter once in the shared
automatic recipient decision. Use the saved Sedes group membership of the
source thread, independent of provider ancestry and sidebar visibility.
Skip filtered routes before loading source text. Keep the event consumed
and leave script, voice, manual Notify and completion callbacks independent.

An adapter may qualify a provider-started reply for **Turn completed → Send to thread**. It must prove an owned live start, successful terminal state, exact visible reply and the provenance of all contributing launches and inputs. Bind observations to the principal, thread, turn and live runtime generation. A missing accepted submission, a job status, a snapshot and replay each convey no independent authority. The actor verifies the settled source, the recipient policy and launch ancestry. Uncertain or routed input suppresses onward routing. Submitted and provider-started paths share a durable, scoped recipient claim. Submission accounting, completion callbacks, source script and voice remain tied to their existing inputs. Claude background `local_agent` replies are the only compiled producer currently qualified for this path.

Pi SDK, native Pi and Codex can Steer the exact active turn. Claude, OpenCode and Antigravity target the conversation and correlate the consuming turn from native input evidence. Grok uses Queue. All seven support exact settled-history reads. Six expose normalized phase evidence for summary selection. Grok supplies settled unclassified assistant text. The recipient publishes through its ordinary enabled tool presentation. The source and recipient can use different backends.

`thread.send@5` completion callbacks are application-owned one-shot consumers.
Across all seven backends, the canonical tool defaults callbacks on for sends
between different threads. Explicit `callback: false` selects a one-way handoff.
Only exact input or completion evidence for a registered or materialized
callback suppresses automatic voice for the consuming turn, from early speech
through published summaries. A pending send for a later turn cannot silence the
current turn. Scripts, recipient routing, and the caller's own reply remain independent.
Each calling thread receives one report per authoritative consuming turn, including a failed or interrupted turn. A reopened turn can report a changed terminal outcome or answer. Selection prioritizes the final reply over intermediary progress. Registration is atomic with admission of the exact send and is authorized only
for an authenticated thread-agent caller; a principal Tool client has no
calling thread and fails closed for `callback: true`. Delivery returns to the
calling thread/session rather than the registering turn. If that thread has a
current active turn, Steer uses the backend’s advertised targeting mode: an
exact turn for Codex/Pi, or the conversation for Claude. A proven stale exact
target demotes the same durable callback input to Queue. Without Steer, or while
idle, normal durable Queue and Submit lifecycle starts a new turn when possible. The provider receives ordinary
user-role input. Every authenticated thread-agent send also snapshots
`agent_message` provenance from its initiating thread, while completion
delivery snapshots `agent_result` provenance from its completed source thread.
The application includes the source title and full Sedes thread ID in both
model-facing headers. It adds the handoff header only at provider delivery
and stores the result header with each queued report before batching. Both origins remain
separate from provider history, so the UI never attributes inter-agent input
to the human or fabricates a provider system/developer message.

The browser's delivery mode is intent, while authoritative server admission
records a separate resolved mode. Apply this matrix atomically with draft
acceptance:

| Authoritative admission state                       | Requested intent        | Resolved mode                                  |
| --------------------------------------------------- | ----------------------- | ---------------------------------------------- |
| Idle or failed                                      | Submit, Steer, or Queue | Submit                                         |
| Running, exact Steer supported                      | Submit                  | Steer against the server-observed current turn |
| Running, conversation Steer supported             | Submit or Steer         | Steer to the conversation at its next opportunity |
| Running, Steer unsupported                          | Submit                  | Queue                                          |
| Running                                             | Queue                   | Queue                                          |
| Running, explicit Steer target is stale or replaced | Steer                   | Queue; never retarget                          |

Transitional, disconnected, recovery, or otherwise uncertain state fails
closed instead of choosing a row from the matrix. The receipt, durable queue
summary, and later fallback retain the requested intent and expose the current
resolved mode so clients reconcile presentation by authority rather than by
their original guess.

Delivery capabilities declare `steerTarget: turn | conversation | null`.
Explicit browser Steer carries a discriminated target and is admitted as a
durable, FIFO application intent. A turn target binds it to the exact normalized
active turn observed by the browser before the provider call. A conversation
target deliberately carries no turn ID: the provider may incorporate it in
current work or start the next turn if current work has already settled.
The application never fabricates a turn ID for conversation delivery.

For turn-targeted Steer, the server must never replace that explicit target
with whichever turn is active when the request arrives. This does not constrain a requested Submit
that resolves to Steer: that operation intentionally targets the current turn
observed by authoritative server admission. Multiple admitted Steers may
coexist, but Sedes invokes the backend serially. An adapter must reject a
stale target and must never retarget it to a later turn. When Sedes proves
during application admission, or an adapter proves before its submission
boundary, that the exact target is no longer active, Sedes preserves the same
durable operation, immutable target, payload, and replay identity while
demoting its effective delivery to ordinary next-turn queue work. An adapter
reports that proof through the normalized `target_no_longer_active` Steer
rejection. Generic rejection, timeout, disconnect, malformed response, or any
crossed-boundary outcome must not take this fallback.
New Steers require an eligible running target. Check current runtime authority,
capabilities, settings and blocking interactions. Unclaimed ordinary Queue
and Submit rows can wait while a new Steer is admitted. A pending automatic
retry, retry delay, claimed or uncertain ordinary input, or unacknowledged
failure blocks new Steers. Direct input carries an explicit Queue fallback
for an ordering conflict. The composer rejects a blocked Steer and keeps
the draft. Input context advertises the target only while admission is
available, including space under the 500-entry limit.
A direct-input Steer for an unbound thread or a
backend without Steer fails closed. Direct-input admission reports a
transitional state that can clear by itself, such as changed runtime authority,
a starting or stopping runtime, an in-place replacement, creation in flight, a
temporarily unavailable delivery mode, or first-send revision churn, as a
retryable 503 `runtime_unavailable`. Only a state the client cannot outwait is
a definitive 400 `invalid_transition`, because clients may discard input on a
definitive refusal. Pending and proven-unsent intents
remain application-mutable; after the submission boundary, cancellation is
unsupported unless a backend
adds a separately normalized, truthfully advertised cancellation operation.
Provider-private queues are not application authority.

A successful provider mutation receipt irrevocably crosses the submission
boundary. Validation, projection, event publication, or local persistence that
runs after that receipt may return an accepted result or a crossed-boundary
failure, but must never expose a clean `invalid_state` or other proven-unsent
classification. The adapter must also fence same-process replay of that
operation until exact reconciliation proves its outcome; a post-receipt local
failure must never cause the same authenticated operation to be submitted as a
new provider turn.

A transport timeout, EOF, or lost response after a mutation was admitted is not
evidence of rejection or non-execution. Preserve the exact owner-scoped operation
receipt until an authoritative inspection or explicit, recorded disposition
settles its outcome. Reconnect and main-process retirement must not discard that
receipt, mint a replacement operation, or blindly replay the mutation. Report
the outcome as unknown when evidence is insufficient; transport loss alone cannot
establish an unsent classification. This rule covers provider mutations
and persistent-sidecar lifecycle, file, attachment, and terminal operations.

Do not infer Steer support from a provider accepting a second prompt request,
from its native UI accepting input during a turn, or from another adapter
folding concurrent requests into one displayed turn. The reviewed provider
contract must prove the advertised targeting semantics: exact active-turn
targeting (or an authoritative pre-boundary target check), or native incorporation
at the conversation’s next opportunity. Both require authenticated operation
materialization, terminal
and replay grouping, serial-dispatch behavior, and interrupt races. A provider
that supports only a next-turn queue continues to omit Steer; Sedes's durable
provider-neutral Queue may still be derived from ordinary Submit and dispatches
only after the active turn settles.

**Steering with queued work.** Keep one queue per principal and thread.
Preserve admission order in storage, snapshots and events. The dispatcher
uses effective delivery mode to select work. A backend may report a dispatched operation that its host
continues to track while the provider has yet to show staging or consumption.
Steer and Queue stay available while a turn runs, and Send is available when it
is idle.

**Automatic batching.** At reservation or claim, take the longest consecutive
group starting at the eligible head, with the same principal, thread,
resolved mode and target. Skip passive nonblocking failures. Allow unsent
composer text with optional inline thread references from one registered
client and terminal completion reports in their original order. Commands,
skills, tasks, excerpts, attachments, historical leading reference lists,
realtime voice requests, ordinary agent sends, previously claimed deliveries
and retries retain their own delivery. Never wait to enlarge a batch. Count
UTF-8 bytes of provider text and separators against the 256 KiB limit.
Check leading slashes after projecting references. Count each selected
reference toward the limit of 16 across the group. For a human-only batch,
also check the 256 KiB limit on the editable draft with chip metadata.
Separate adjacent human messages with a blank line. Use a blank line,
`---` and a blank line at each report boundary. Keep the existing agent
report text unchanged.

In one transaction retire the originals as `combined` and claim the parent
at the first position with its own operation ID. Charge each active member
once. One receipt, retry anchor, completion observation and provider item
cover that operation. Each member retains its admission and operation IDs,
content and authenticated origin. Expand members for display and agent reads,
including reload and fork. Reconcile optimistic messages by these IDs.
Never resubmit individual members of a claimed batch or infer grouping from
provider text. The following receipt and evidence rules apply per delivery.

A batch with any human member uses the first human's client origin and
human failure barriers. Only a reports-only batch qualifies for indefinite
transient Steer retries or a nonblocking proven failure. Restore is limited
to human-only text. A proven-unused delivery containing reports may be
retried as a whole at the tail. Its membership and attribution are immutable
across linked attempts, explicit retries and Queue fallback.

- Choose the earliest pending or retrying Steer, skipping unclaimed ordinary inputs
  and Steers with matching `pending_materialization` receipts. Provider
  calls stay serial. A prepared, merely dispatched or uncertain Steer
  prevents further calls. Later Steers may still be admitted. A confirmed
  invalid-state requeue becomes ordinary work once the claim is cleared.
- Recheck selection and the stored operation and target when reserving a
  Steer. Manual promotion requires an eligible user-created first row and
  no outstanding Steer. Promotion consumes no new slot. Before claiming
  ordinary work, recheck priority and authoritative settlement inside the
  transaction, including after asynchronous retry-anchor acquisition.
- Keep a paused Steer bound to its target through blocking interactions
  and runtime transitions. A known replacement turn makes the original
  exact target stale even if the replacement is waiting for approval.
  Only a backend that advertises
  `supportsSettledConversationSteer` may start the next turn with an
  admitted conversation Steer. For these backends a background approval
  can outlive the main turn without blocking delivery after settlement.
  A server-selected automated Steer can
  return to its original queue position on `queue_fallback_available`
  when the adapter proves a capacity refusal before admission and safe
  reuse as Submit. A retryable error alone is insufficient.
- A resolved Steer can retry in place on conversation acquisition failure
  or an explicit adapter guarantee (`steerRetryAvailable`) that a transient
  failure left the operation ID safe to use again. Require a retryable error
  before the submission boundary and reject unknown outcomes. Manual promotion
  restores the prior Queue state. Codex opts in for safe preflight and
  capacity failures. Claude and Antigravity opt in for specific pre-admission
  capacity limits. Pi SDK, Pi and OpenCode provide no retry proof. Grok has
  no Steer.
- Commit receipt release, reservation restoration and the retry decision in
  one transaction. Keep the target, operation and sequence. Back off from one
  second exponentially with up to 25% jitter and a 60-second delay cap.
  A new Steer can shorten the head's wait subject to the base cooldown.
  Recheck the saved deadline on wake and restart. Acquisition failures keep
  trying at the cap. So do transient agent result Steers, including proven
  overload. Other automated capacity refusals retain immediate Queue fallback.
  Input preparation and other eligible deliveries have five retries.
  On exhaustion move the unsent Steer to Queue with its original position.
  Demote waiting retries when the thread settles or an exact target ends.
  Reset the Queue budget.
- Each Steer keeps its own evidence. Reconcile each on settlement and restart,
  including uncertain writes. An acknowledged enqueue awaiting materialization
  never authorizes a replacement. Uncertain writes use background checks for
  up to one minute. A new Steer can advance an earlier check. Late exact
  acceptance of either attempt resolves the original input.
- One narrow exception permits a duplicate after a lost reply. Only a Codex
  write timeout recorded as `steerOutcomeUnknown` can qualify, after 30 seconds
  and before the confirmation window closes. Require fresh adapter proof
  (`steerResendAvailable`) for the same live turn, recheck runtime readiness
  and target, and reserve one fresh operation ID on the original row before
  sending. Stop disarms it, including during preparation. Force reset retires
  it. Preserve both identities and the original callback and completion owner.
  Both copies can execute. Restart never grants an extra attempt. Pi SDK, Pi,
  Claude, Antigravity and OpenCode check evidence only. No ordinary Submit
  enters this path.
- Report `pending_materialization` when the provider still holds a Steer.
  A failed history read for acknowledged input at confirmed idle starts
  background checks with resend disabled. Revisit undismissed unconfirmed
  deliveries on settlement. Only explicit `unusedCompletedTurn` proof for
  every attempt on the same normally completed target can move an
  unacknowledged Steer to ordinary Queue. This also covers a disconnect or
  server restart mid-write. Any Stop or acknowledgment vetoes this recovery.
  Preserve the original queue position and attempt links. Mark that row
  `queueOnly` so it cannot re-enter Steer recovery through manual promotion.
- Ordinary Submit and Queue work never passes a Steer awaiting materialization.
  **Idle Send behind unconfirmed Steers** is admitted as durable queue work
  behind them and dispatched only after each earlier Steer has resolved and the
  conversation is authoritatively settled. A conversation-targeted Steer the
  provider takes after the turn's result starts the next turn itself, so a
  Send dispatched ahead of it would race it for that turn and could run before
  input the user sent earlier. Queue ordering keeps the user's order, keeps
  every Steer's exact evidence unambiguous, and needs no provider queue: the
  Send is Sedes's own work, visible and cancellable until dispatch. A
  withdrawn Steer becomes a failed entry. A failed user Steer with a known
  refusal or a still-uncertain write pauses all delivery, even earlier queued work. A confirmed
  `not_sent` automated Steer allows earlier entries to proceed. Later
  entries wait for resolution unless this is a clean pre-delivery failure of
  an agent result. These reports and terminal unconfirmed Steers carry
  `nonBlockingFailure` and leave dispatch order. Withdrawals and historical failures keep
  their barrier. Explicit Retry of a proven-unused report adds a fresh
  operation at the tail and preserves the original agent attribution.
- A legacy draft-source Steer (admitted before queue-owned Steer) keeps its
  exclusive mutation barrier while it awaits materialization.

| Backend | Several unconfirmed Steers |
| --- | --- |
| Claude | Implemented. Each input is tracked by its own identity in the handle or the persistent owner, accepted on its own `command_lifecycle` `started` frame placed by stream order, and withdrawn on its own `cancelled` frame. The handle refuses an overlapping send, which the serial queue never issues. |
| Pi SDK | Implemented. The driver holds an ordered set of pending steers; each is correlated to its own authenticated submission marker and user entry in order, and each unused one gets its own `lost` marker. A steer intent never displaces earlier pending steers. |
| Pi | Implemented. Signed per-input receipts bind each native user entry to its exact target turn and operation; pending inputs remain individually unresolved until consumed or lost. |
| Codex | Implemented. The handle keeps one record per operation; each resolves on the exact `userMessage` item carrying its client identity, or by its own absence once its target turn is terminal. |
| Grok | Intentionally unsupported: no Steer, so active-turn input waits in Queue. |
| OpenCode | Implemented. Each native inbox ID has scoped immutable private input evidence; exact user/Delivered evidence materializes that input, exact Cancelled or gap-qualified Revert withdraws it, and pending admission alone remains unresolved. |
| Antigravity | Implemented. The exact host-owned ACP prompt can stay dispatched across a long turn. Signed staging admits the next Steer. Signed native consumption confirms the input. Receipt and history changes reconcile each operation separately. |
| In-memory conformance | Its Steer is accepted at the provider boundary and never awaits materialization, so no unconfirmed set forms. |

An uncertain queue entry must keep a persistent queue-paused explanation and
an available reconciliation action visible, including when its user message
already appears in history. Later queued messages and the current draft remain
intact. The existing thread recovery command also reconciles an ordinary queue
head without requiring a separate uncertain mutation receipt. Automatic checks
may close uncertainty only on authoritative acceptance or exact nonretryable
withdrawal proof. Absence of evidence must not cause another send.

After reconciling uncertain input and routing Steer, dispatch must prove that
the queue head is pending or its retry is due before acquiring a conversation
or reading a provider retry anchor. Repeated settlement for an empty queue, a
failed blocking head, or a future retry must not perform provider work. Keep
the retry wake-up armed. A queue timer rechecks eligibility without treating
elapsed time as evidence of settlement. All compiled backends share this rule.

For a Sedes-authored Send or Steer, every compiled backend must project the
authenticated application delivery operation ID on the resulting normalized
user message. Durable queue snapshots and events must expose that same required
operation ID separately from the queue entity ID. Browser presentation may use
the operation ID to show immediate client-owned input, but it remains outside
authoritative normalized turns and items and reconciles only by exact identity.
Matching text, time, adjacency, queue set difference, or backend name is never
sufficient. Durable queue acceptance is positive evidence: disappearance of a
healthy accepted queue row before the normalized user item arrives does not
prove rejection and must not retire the client-owned correlation bridge.
Replacement snapshots and incremental events have the same reconciliation
obligation.

Ordinary user inputs admitted as Submit outside the current composer use the
same provisional transcript presentation once they can start. A pending
Submit waiting for other work stays actionable in the pending list.
Eligibility follows the resolved admission mode, ordinary user origin,
queue order and delivery state. In particular,
dispatching a queued input with the provider's Submit operation does not turn
it into a provisional Send. Attributed inputs, Queue, Steer, retry-wait,
failure, and uncertainty retain their existing cards and controls. Presentation
state is separate from composer ownership and must never clear, restore, or
overwrite a draft.

An eligible server-owned Submit reserves its live transcript position before
its full-content read completes. Transcript selection and pending-input strip
exclusion share one rule, so content loading never exposes a transient queue
control card. A loading placeholder is not a message preview: only complete
normalized content may become the message body. Bounded content-read exhaustion
and content-capacity failures remain distinct from delivery uncertainty and
offer only a read-only content retry. Views that cannot show the live transcript
retain their pending-input surface.

The authenticated principal/thread-scoped queued-input detail read exposes
full normalized content and retained status with a consistent thread revision,
without runtime attachment, mutation, or provider calls. It verifies the
application-owned acceptance correlation before exposing an accepted operation
identity. The browser uses exact operation identity for deduplication and
retirement, fences stale reads, and bounds retained content and retries. Queue
absence alone is ambiguous; acceptance keeps the provisional message until its
exact user item arrives, while proven cancellation removes it. These shared
application rules apply unchanged to all compiled backends and
introduce no new backend capability or provider-specific submission path.

Codex and Pi implement this contract through their existing exact-target Steer
operations, pre-boundary stale-target classifications, and authenticated
delivery correlation. Active Submit may therefore resolve to Steer for these
backends. Codex's provider-private adapter recognizes only its exact reviewed
`turn/steer` no-active-turn and expected-turn-mismatch rejection responses;
unknown wording fails closed. Both remain pending until provider
materialization is observed: an accepted receipt only admits the input to the
provider's volatile queue for that turn. Claude implements conversation-targeted Steer via
native `priority: "next"`. Native enqueue is pending materialization until
exact per-input evidence that Claude took the steer: its own `started`
lifecycle frame, or a consumption stamp. The frame's position before or after
the running turn's result identifies the receiving turn, so the steer
materializes where Claude took it, mid-turn when folded, and later Steer can
follow in the same turn. The turn's result only cross-checks that placement;
a contradiction is logged and never rewrites it or causes a resend.
Earlier assistant activity is never acceptance evidence for a new steer.
The owner-scoped operation and native message identity survive reconnects;
uncertain delivery never triggers a replacement send. Grok advertises no Steer;
active Submit resolves to durable Queue and direct Steer fails closed.

For a queue-owned Steer, terminal tracking loss or expiration of the
confirmation window closes the scoped receipt as `failed_unknown` and
marks its queue row failed in one transaction. This is an unknown outcome.
Do not offer Retry or silently create another Queue item. Retain the
original identity to reject mutation replay. A passive **Delivery not
confirmed** note allows dismissal without blocking later delivery. Late
exact consumption evidence can accept an untouched failure until dismissal.

For an ordinary Submit, explicit or recovery reconciliation can also return
`failed_unknown`. Its uncertain head becomes a
failed, unacknowledged item with a diagnostic that preserves the unknown
outcome and asks the user to review the conversation first. It still blocks
later queued input until the user dismisses, deletes, or restores it;
restoration returns the text to the draft and sends nothing. The automatic
dispatch check closes uncertainty only on positive acceptance or exact
nonretryable withdrawal proof. A retryable rejection never authorizes an
automatic resend. Tracking is
terminal, so there is no late-acceptance path for a failed Submit. `unresolved`
keeps the head uncertain. Claude returns `failed_unknown` for Submit when its remote delivery owner
ended and tip-correct history shows no acceptance. Antigravity requires an
ambiguous terminal failure and a fresh, quiet native inventory after the
receipt with no evidence of consumption. Automatic checks preserve that
receipt for explicit recovery. OpenCode returns it after
losing the original continuous input tracker when a ready replacement
subscription, pending-inbox read, then exact-message read cannot recover
positive evidence. Stock OpenCode has no default durable event replay, and
revert can erase both inbox and history. Codex, Pi, and Grok return only
accepted, not accepted, or unresolved. A healthy pending tracker or elapsed
time alone never justifies `failed_unknown`.

The same disposition applies explicitly to completion-callback delivery. Pi SDK,
Pi, and Codex use their already-audited application delivery correlation and
exact-target Steer paths when the calling thread is active. Claude uses its
conversation-targeted Steer path; OpenCode uses its exact private consumed-input
correlation and conversation-targeted Steer. Antigravity uses its native
consumption evidence and conversation-targeted Steer. Grok uses shared durable
Queue. Every compiled backend consumes the same normalized
authoritative-completion observation through the application. Grok's callback result is limited to ordinary
assistant-message text finalized before its normalized terminal event; later
tool-only enrichment is outside this callback contract and must not delay or
rewrite the materialized result.

A provider queue priority, fold-now hint, second-prompt API, input UUID echo, or
command-lifecycle notification is not by itself exact-target Steer evidence.
The provider boundary must atomically accept both the immutable expected active
turn and authenticated application operation, then return a typed receipt that
either proves acceptance for that exact turn, with any pending materialization
state modeled explicitly, or proves before submission that the target is no
longer active. Durable provider history must preserve the same
operation-to-turn association for restart reconciliation. Interrupt must also
expose reviewed semantics for every accepted but not-yet-materialized input,
including whether it survives, is cancelled, or is fenced from a later turn. If
any of target admission, receipt, history grouping, or interrupt-race evidence
is absent, advertise only provider-neutral next-turn Queue and omit Steer.

User Stop targets the conversation, with an immutable application operation ID
and a server-admitted 30-second deadline. Provider handles publish an independent
`ConversationControl` after validating their existing native owner, before
history hydration. The actor manager borrows only that scoped, live generation;
Stop never opens a query or attaches a new native owner to make control available.
Stop availability for an active interactive conversation is independent of new
input support. A recovery handle may advertise no delivery modes or settings
while retaining control of its exact existing native generation; the normalized
Stop descriptor must remain available in that state.
A failed first projection keeps the same valid handle and environment lease for
control and later history recovery within the normal retention grace. Failed
initial hydration can be reclaimed under runtime-budget pressure and after
retention; it cannot pin an unreachable owner indefinitely. No snapshot means
unknown readiness, never idle. Archive still requires proven quiescence, while
force reset can close the exact retained unprojected generation. Control
borrowers pin owner resources and all cleanup waiters are released when the
last control borrow ends.

A per-owner native-effect fence serializes Stop with first Send, queue-owned
Send and Steer. Only the actual provider calls hold it: runtime acquisition,
history hydration and the queue mailbox never block control admission. A Stop
whose original deadline expires while waiting on a provider effect cannot
dispatch later. Its receipt stays prepared until the fence admits the driver
call, so expiry before dispatch is proven nonapplication rather than an unknown
native outcome. Pi and Claude use their native session/query cancellation; Grok selects
one current prompt and requires its cancelled settlement, since writing an ACP
notification is not acknowledgement. Codex selects its current native turn from
control metadata and turn shells without hydrating item history, and sends one
exact-target interrupt. An authoritative idle observation accepts a no-op.
A stale native target is nonapplication; old-turn disappearance alone never
proves command acceptance. Drivers record operation/generation evidence before
effects. Persistent Claude owner evidence survives main-client replacement;
`claude_runtime@5` and `claude_persistent_runtime@9` are required, without
older-contract parsers.

The deadline includes pending-input withdrawal and carrier/SDK acknowledgement.
An uncertain receipt is reconciled read-only; no internal retry can resend Stop
or chase later work. Persist and preserve the original deadline on replay and
startup recovery. Expiry rechecks preserved queued inputs, including after restart,
and terminal replay returns its stored diagnostic to the browser. Gateway expiry
works independently of a stalled driver:
possibly dispatched unresolved Stop becomes terminal `failed_unknown` with a
bounded diagnostic. A separate user pause holds waiting work. Late acknowledgements
cannot reopen it or mark a replacement turn stopping. Confirmed acceptance stays
accepted while native events determine actual settlement. Proven nonapplication
retains the established receipt-deletion policy for a later explicit invocation.
Migration 119 removes old prepared receipts, preserves accepted receipts and
closes old uncertain turn-targeted receipts without dispatching session Stop.

Automatic interaction cleanup attempts only the exact original response/cancel.
A failure is reported to the matching binding and projection; it never falls
back to broad session Stop or abandons unrelated replacement interactions.

OpenCode qualifies exact pending-input cancellation independently of its Stop
acknowledgment. A successful inbox DELETE may be a native no-op after promotion;
only exact withdrawal evidence closes the input as not sent. Missing inbox and
history rows are insufficient because native revert can erase both. Cleanup
shares the original Stop deadline; failure leaves the input unresolved. A fresh
explicit Stop can retry pending withdrawal, but replay of an accepted Stop never
interrupts later work. This applies to an uncertain ordinary Submit as well as
Steer. No Sedes Queue row that has not crossed its provider boundary is removed.

**Stop and pending inputs.** The shared policy is:

- An interactive Stop holds the scoped queue in the interrupt receipt
  transaction. Recheck it before claim and inside the native effect fence.
  Reconcile previous calls even during a hold. A proven rejection releases
  only that hold. After authoritative settlement, return unsent exact-turn
  Steers to Queue in place. Do the same for conversation targets unless
  the backend supports steering a settled conversation. Admit ready reports
  before clearing an empty hold. With work remaining, retain the pause
  across clients and restarts. Natural completion alone never creates a pause.
- The newest outstanding Stop identifies the pause. All overlapping Stops
  must settle before Send becomes available. Return the current pause and
  queue in the same projection for HTTP mutations and stream events.
- **Send** resumes after checking pause identity, scope, revisions, draft
  and eligibility. Appending a draft, clearing it and releasing the pause
  share one transaction and replay receipt. An empty composer only resumes.
  Wake the dispatcher after commit. Keep failure and uncertainty barriers.
- Every Steer the provider accepted but had not started or consumed when Stop
  landed returns to the user as not sent, each on its own evidence. It must
  neither start a turn after Stop nor disappear while Sedes records it
  delivered, and it is never resent automatically. Runtime retirement or loss
  of the process holding it has the same outcome when withdrawal is proved.
  OpenCode is an explicit stock limitation: interrupt preserves its inbox, and
  bounded withdrawal can fail or lose its acknowledgment. Such an input remains
  unresolved and can still run later; Stop success does not prove its removal.
- A Steer the provider already started or consumed belongs to the stopped
  turn and is accepted with it.

Each backend proves the outcome per input: withdrawal evidence the provider
emits for that input, or the input's absence from final history once its
target turn can no longer use it. A receipt list, an empty provider queue, or
a missing history row while the target turn can still use the input is never
evidence. A proven withdrawn input (Steer or ordinary Submit) reconciles `not_accepted` with
`retryable: false` and a bounded not-sent `diagnostic`; the queue fails the
entry with the normalized `failureReason: "not_sent"` (the browser labels it
from that field, never from diagnostic text). A direct withdrawal before
the submission call returns must carry `withdrawn: true` so the same barrier
applies. Later entries wait for explicit resolution, including Retry or Dismiss
for an agent result. Insufficient evidence stays unresolved (or `failed_unknown`
for terminally lost conversation-Steer tracking), never a guess.
`not_accepted` with `retryable: true` permits a fresh dispatch only for input
proven unsent before provider acceptance, such as pre-boundary stale-target
evidence or a provider refusal; the queue keeps that as Sedes's own work, which
the stale-target rule dispatches after Stop. A backend may instead return
`retryable: false` for a conclusively never-dispatched operation when that
operation must not be reused. OpenCode does so for its private `not_applied`
receipt; this is positive local non-dispatch evidence, not inferred native
withdrawal. The queue marks that input `not_sent` for explicit restore or dismissal.

Steer reconciliation receives `steerTarget` for the durably recorded target.
For an exact turn the gateway supplies a binding-aware `matchesBackendTurnId`
predicate. The driver checks native history against that identity before
claiming the target ended without the input. Absence alone never authorizes
a resend.

| Backend | Accepted Steer not yet started when Stop lands |
| --- | --- |
| Claude | Withdrawn by `cancel_async_message` for each Sedes input awaiting its start, before the interrupt, by the owner holding the query's inputs: the handle for a local query, the persistent owner for a remote one, including a steer an earlier main attachment sent. The exact evidence is that input's `command_lifecycle` `cancelled` before any `started`. |
| Pi SDK | Withdrawn by clearing Pi's generation-volatile steering queue before the abort (Stop and retirement). The exact evidence is that input's authenticated `lost` submission marker, written when its run settles, or restart reconciliation finds its generation gone, without its user entry. |
| Pi | Managed Stop brackets native queue clearing and abort; signed per-input lost evidence withdraws each cleared input without replay. |
| Codex | Dropped by Codex's interrupt, which clears the turn's pending input without an event; it can never start or join a later turn. The Steer stays pending until its exact `userMessage` appears. The evidence is its absence from final history once the target turn is terminal (complete legacy read) or the thread is settled (stable paginated cuts). Residual: a forced abort after Codex's 100 ms interrupt grace can leave a just-drained Steer in model history without its item. |
| Grok | No Steer; active-turn input waits in Queue. |
| OpenCode | Native interrupt leaves inbox entries intact. Within the same deadline, Sedes deletes each exact private pending input and requires its Cancelled event or a gap-qualified Revert proof; successful DELETE alone is insufficient. Consumed user/Delivered proof always wins. A healthy remaining pending input stays unresolved. Lost original tracking without replay or surviving input becomes failed_unknown, never automatic resend. The same evidence rules apply to uncertain ordinary Submit. |
| Antigravity | Stop requires the exact prompt callback and fresh native cancellation/drain evidence, including tools, child work, and continuations. Permission rejection alone is not proof that a queued Steer was withdrawn. Missing proof remains unresolved; consumed input always wins. |

A tool call Stop aborted normalizes as `interrupted` (item status and tool
phase) only on exact provider evidence, kept inside the backend; otherwise the
provider's own outcome stands. Claude requires both its tool-use interruption
marker after the stopped batch and, on each call, its exact stop result; a
sibling that failed on its own keeps `failed`. Pi, Codex, and Grok expose no
exact per-call abort evidence (Pi records an ordinary error result, Codex's
command and tool statuses have no interrupted value, and ACP tool statuses
have no cancelled value), so an aborted call keeps the provider's reported
outcome. The in-memory conformance backend keeps the statuses it scripts.

Up to 16 selected thread references carry a bounded title snapshot and a
Sedes thread UUID. Preserve the ordered text and reference parts in the
existing draft, stash, queue, retry and immutable delivery source. A typed
composer snapshot uses fingerprint version 3 and retains its format on fork.
In a version 4 batch snapshot, keep the typed parts on each originating
human member alongside its exact provider text. Restore from those parts
and literal text in order. Never infer a selection from a Markdown link
or a report. The parent carries only the combined provider text.
The shared delivery path expands each reference to a Markdown link with a
`sedes-thread:` UUID target for the provider. Browser history gets the ordered
`thread_reference_body` part only from an ordinary composer's captured source.
The browser searches candidates in the authenticated source thread's project
or across the principal's inventory. Results are ordered by latest activity,
then by thread ID. A continuation keeps its source, scope and query through
draft autosave. The next page rechecks candidate eligibility. Historical references
that recorded only a list keep their leading display. A thread reference
grants no tool or resource authority. Use Chat to stage and submit references.

Text, context excerpts, attachments, and structured Task references are
normalized application input, not provider-native IDs or browser-selected
paths. Composer inputs admit up to 16 unique Task references; their captured
content shares the existing 256 KiB input budget with text and context. These
count limits apply to all seven backends through shared application validation.
Before provider delivery, the application materializes one immutable,
ordered delivery snapshot containing the original text, context, Task
snapshots, and path-free attachment descriptors. That snapshot and its
`deliveryOperationId` are authoritative for operation fingerprints, queues,
retries, restart reconciliation, and normalized history restoration. Retain it
for accepted or uncertain outcomes; remove it only after authoritative evidence
proves non-acceptance. A backend must not create a second input snapshot,
attachment or Task store, replay record, or security policy.

Conversation excerpts may mark a quote captured through a highlighted-question
shortcut. This presentation field is scoped to the thread's existing excerpt
data, enters drafts and delivery snapshots, and reaches the browser in client
protocol 176. Pi SDK, native Pi, Codex, Claude, OpenCode, and Antigravity use the same
normalized excerpt schema in their existing delivery paths. Grok does not
accept context excerpts. OpenCode restores the excerpt from the shared
immutable delivery snapshot, which preserves the presentation field without
parsing it from the native prompt. The field controls the quote border and
confers no authority to read or navigate to the source. Client protocol 191 also carries plain-text summary excerpts with the source thread ID, turn ID, and displayed summary revision. Drafts, delivery, and history retain that captured text through the same supported providers. The IDs are provenance and never authorize a summary lookup.

Signed attachment carriers and replay fingerprints validate staged paths using
the shared normalized absolute-path contract, including native Windows drive
and UNC paths, independently of the main server's OS. Keep exact path spelling
in signed payloads and reject ambiguous, relative, traversal, or control-character
paths. Construction and fingerprint validation run before provider dispatch;
failures are normalized clean rejections with `crossedSubmissionBoundary: false`,
never evidence of an uncertain send. Codex uses these carriers for files and
nonvision images alongside native image paths; Pi uses them with remote Windows
workspaces and canonical image bytes. Claude and OpenCode use the same validated
carriers on their supported POSIX execution hosts; native Windows execution is
unsupported for both. Grok retains local POSIX attachment handling and does not
consume this carrier. Pages and image tools read file references through the
exact execution-host Files provider, with no main-host filesystem fallback.
Supplemental Files root policy checks and labels use that root's path grammar.

A delivery snapshot holds each Task, scope included, as it was at acceptance,
in Task attachment format v1. Normalized `task_context` message parts, from backends and to the
browser, carry only its scope-free display projection (`MessageTaskContext`:
ID, title, details, completion time, and revision), which is everything a
renderer reads. The whole snapshot stays on the server, in queued inputs,
creation attempts, mutation receipts, and delivery snapshots, and in provider
transcripts as authenticated carriers that history projection re-parses:
Codex requires byte equality with the re-serialized snapshot plus its HMAC,
Claude verifies a tag over the re-serialized JSON, and Pi verifies its
task-context marker HMAC and recomputes its submission fingerprint from the
stored contexts on replay. Snapshots accepted before projects existed carry
the scope `{ kind: "workspace", workspaceId }`, and rewriting them would break
those signatures and fingerprints.

The server-only schema in `src/server/domain/materialized-task-contexts.ts`
defines format v1 field by field, with its own limits, and does not follow the
live Task schema. It accepts exactly that strict legacy scope beside the
current ones, and it transforms nothing: parsing emits keys in v1's order, so
a parsed snapshot re-serializes to its original bytes. A live Task becomes a v1
snapshot by taking v1's fields only (`materializeTaskContext`), so Task fields
added since, such as `backlog`, never reach a snapshot. Only carrier
inspectors and stored-row parsers use the schema; it is never part of a
browser or normalized backend contract. Changing it changes how every stored
and signed snapshot parses, so a different attachment shape is a new format
version that Sedes writes from then on while still reading v1. Migration 127
rewrote only contexts no provider had received (pending, never-retried queued
inputs and unsubmitted creation attempts), and the server never writes the
legacy scope again. This is the one permitted legacy Task shape under the
historical-carrier rule in
[Configuration and persistence](#configuration-and-persistence). Every
stored carrier must stay parseable byte for byte, and tests cover history
projection, reconciliation or recovery, and replay for each carrier with
legacy and current scopes, v1's literal bytes and limits, and a live Task with
fields outside v1.

Before crossing the provider boundary, Sedes resolves scope and ownership,
stages immutable attachment bytes through the exact execution environment, and
rechecks descriptor equality, byte count, and digest. An execution-environment
path may be remote and is never a Sedes-local byte source. Scope, integrity,
open, and read failures must settle before provider delivery. The backend then
performs only the provider-supported wire projection: for example, plain text,
a staged path or resource reference, or native image bytes. Provider history
decoders report exact native correlation as a `deliveryOperationId`; the common
application layer restores the authoritative original text, context, Task, and
attachment parts from the delivery snapshot. Provider text, echoed manifests,
or fuzzy text/time matching are never used to reconstruct normalized input.
When a provider-native fork retains correlated source messages, copy the
corresponding application delivery snapshots into the child thread atomically
with its durable fork reservation. The child must not depend on a
provider-private Task or attachment write carrier for normalized fork history.

When a staged image is both model-visible content and a user-addressable file,
project both facets when the provider supports them: native image content for
visual understanding and the exact staged path/resource for explicit file
operations such as copying it into the workspace. Tell the model that native
pixels are already present and that the path is for requested filesystem work,
so it does not need to reread the file merely to inspect the image. The path
remains read-only staging authority, never normalized browser content or a
Sedes-local byte source.

A provider-native image item may already carry a usable path, or the provider
may materialize and disclose its own session copy. Treat that as the file facet:
do not also inject a Sedes staging path, duplicate resource link, or redundant
guidance. Preserve a Sedes path carrier only for backends whose native image
bytes do not otherwise give the model a usable filesystem location. Ordinary
file attachments keep their independently reviewed path/resource projection.

## Provider output artifacts

Provider-produced output is a different authority from composer attachments.
An input attachment is principal-authored application state prepared before a
provider boundary; an output artifact is immutable provider result data
observed after that boundary. Do not route provider output through the composer
upload, draft, staging, delivery-snapshot, or Task paths, and do not infer one
capability from the other.

A backend may contribute a standalone normalized image only from an exact
reviewed native item and an exact byte source. The backend owns native item
parsing, completion semantics, correlation, and any native result, URL, or
path. The shared `OutputArtifactService` owns server-derived
tenant/principal/thread scope, stable identity, the 16 MiB canonical byte
ceiling, byte and media validation, digesting, immutable storage, duplicate
observation, and content retrieval.
Provider bytes, base64, URLs, and paths stay out of normalized history,
diagnostics, logs, and browser event payloads; the normalized item carries only
the opaque artifact ID and bounded media, size, digest, filename, and alt-text
metadata needed by the common renderer.

Markdown image destinations are presentation text, never provider-output byte
authority. The common Markdown renderer must not fetch or display pixels from
relative, same-origin, remote, `data:`, or `file:` image destinations. A backend
may remove an exact reviewed provider echo from normalized text, but displaying
the pixels still requires a normalized image item backed by the common scoped
artifact service. Do not turn a provider path or Markdown URL into a browser
fetch or an implicit artifact fallback.

Every backend capability document must state
`providerOutputArtifacts.nativeImage` explicitly. Advertise it only when the
selected backend/profile can project a reviewed provider-generated image item
through this durable contract. Backends that only accept image input, expose
bounded tool-result image metadata, publish only viewed images, or have no
reviewed output path report `false`. The flag describes provider-generated
output and does not flip for viewed images.

Every image item declares its `origin`: `generated` for provider-generated
output, or `viewed` with `capture: "provider_input"` for the exact in-band
bytes the model received or `capture: "file_snapshot"` for a later read of the
named file. Choose the capture from the actual byte source; never label a
snapshot as provider input.

History replacement, pagination, replay, reconnect, and repeated live/history
observation must resolve the same artifact rather than write another copy or
briefly expose provider-private content. An invalid, oversized, incomplete, or
unavailable native result projects a bounded unavailable item or the backend's
truthful non-image fallback; it must not fabricate bytes, follow an
unreviewed URL, or reread an unrelated path. Tool-result image content already
accepted by the bounded tool-result projection remains a separate transient
presentation and does not become a durable output artifact implicitly.

Byte access must occur in the namespace that owns the result. An in-band native
result can be validated without filesystem access. A backend that exposes only
an execution-environment path needs a separately implemented local or remote
reader with bounded no-follow, identity, size, and digest checks. Never treat a
provider path as local to the Sedes server, silently fall back from SSH to
local access, or claim a sidecar operation that is not implemented and
configured.

Path-based provider image capture goes through the backend-neutral
`ViewedImageCaptureService`. The backend supplies its scoped binding, a stable
opaque publication key derived from native coordinates (never the path,
filename, bytes, or a rewritable native ID), the absolute path, and
cancellation; it never receives a general Files provider. The service derives
workspace and environment, reads only through that exact environment's Files
provider, and rechecks binding and environment authority inside the publication
transaction. A retained association wins over rereading on every observation,
even after the source changes or disappears, and it is presented as a snapshot
at capture time rather than provider-byte identity. When the native item
cannot attribute a path to the configured execution host, document that
topology limit instead of guessing.

In-band viewed-image bytes, returned inside a provider tool result, go through
`OutputArtifactService` directly with an opaque publication key derived from
native coordinates, never through the Files-based capture service, which would
reread the file instead of keeping the bytes the model received. Decode
strictly and bound the bytes before publication. A synchronous history
projector must not decode or publish; it looks up retained associations and
lists the missing ones for the handle or an async caller to publish before
reprojecting. Decide recognition from complete tool arguments: a backend that
streams arguments holds the item until they are complete, because an emitted
item cannot change kind.

Project a view as a `viewed_image` item carrying only the path's final
component as `fileName`. Where the provider reports the read in progress, the
item may be `streaming` and then settle as `completed`, `failed`, or
`interrupted` with its tool call; otherwise project it terminal. A failed
item's error is Sedes-written and path-free: provider error text that may
contain paths is never copied into a viewed-image error. Add the image as a
separate child in the next reserved source-order position, and deliver a late
child as a new item, before any turn update that follows it, rather than
mutating a terminal item, reopening a completed turn, or forcing a resnapshot.
`viewed_image` is a standalone, non-activity kind: summary mode passes it
through unchanged, and the browser discloses the directly following image only
when its origin is `viewed`, so a generated image is never disclosed by a view.

The current reviewed dispositions are:

- Codex: completed native `imageGeneration` PNG results (`generated`), and
  path capture of completed `imageView` items on the thread's configured
  execution host (`file_snapshot`).
- Claude and Pi: in-band provider input from their built-in read tool
  (`provider_input`), for Claude's `Read` of PNG, JPEG, GIF, or WebP paths and
  Pi's `read` of those or BMP paths. Neither has a generated-output path.
- Grok: generated only, from exact completed owned-local `ImageGen` and
  `ImageEdit` JPEG results (`generated`). Image reads intentionally stay tool
  cards.

`providerOutputArtifacts.nativeImage` is `true` only for Codex and owned-local
Grok. It is not proof of Files availability or native-executor attribution.
The complete byte and topology contract is in
[Provider output artifacts](output-artifacts.md).

## Creation, binding, and forks

A project is a principal-owned `projects` row, and every workspace (a
location) references exactly one; see
[Projects and locations](architecture.md#projects-and-locations). Project
identity is that ID. Equal project or directory names never establish shared
identity or grant authority; only an explicit move or merge changes
membership. Sidebar Scope, the Projects view, project stacks, and archive
grouping key on project ID. Project scope is a viewer-local browsing
preference, and creation must resolve it to an exact workspace and target,
asking for a location when the project has several. All compiled backends
continue to receive the existing exact-ID
creation contract and never receive a project ID. Files and workspace and
thread agent-tool authority retain their workspace and environment boundaries.
Project-scoped Tasks and Workpads are shared by every location of the project,
and agent tools reach them from its member environments, those hosting one of
its active locations, under the host rule in
[Project resources](agent-tools.md#project-resources). Membership grants that
reachability only through those environments; it is not a separate access
boundary.

Creating or importing a thread establishes a durable binding between one
Sedes thread and one provider-native conversation under the exact target,
environment, and workspace. Partial success must be recoverable without
creating duplicate provider conversations.

For a provider-assigned session already bound before the first prompt, keep
creation and delivery evidence separate. A deterministic, typed settings
rejection before dispatch or an exact `not_sent` reconciliation can settle
the thread as bound while aborting only the first input. Verify the scoped
creation provenance and submission attempt, save the binding detail and
retain a consumed composer input as a failed, restorable queue item in one
transaction. Never claim acceptance, repeat creation or overwrite a newer
draft. Diagnostics or missing history alone cannot authorize that transition.
Antigravity supplies these proofs. Pi SDK, Pi, Codex, Claude, Grok and OpenCode
retain their existing first-submission recovery contracts.

A same-settings configuration copy is ordinary unbound draft creation, not an
import, binding, or fork. Scope, workspace, target, and configuration are
derived from the authorized source on the server. Every compiled backend must
capture its complete durable desired next-turn configuration into canonical
Saved-Agent-style overrides, revision-fence that capture inside the child
creation transaction, and revalidate it through the current catalog and policy;
incomplete, custom, stale, or disallowed state fails closed without substituting
defaults. The exact Sedes tool policy is captured and fenced in the same
transaction. The new thread receives independent revision-zero settings and
tool state, while drafts, history, bindings, provider identity, lineage,
attachments, queues, Tasks, automations, managed clients, and runtime-generation
observations do not transfer. Creation capabilities are recomputed from the
current target rather than persisted from the source.

Claude fences this copy with its dedicated desired-settings revision. Its
overall settings revision also tracks effective runtime evidence, so an attach
or observation refresh must not be treated as an edit of the captured desired
tuple. Desired writes advance both revisions; the copy still rejects concurrent
edits, including values changed away and back. This provider-private split does
not change other backends' settings contracts or normalized capabilities.

An application-assigned provider identity uses the backend's explicit
`reserveBackendConversationId` formatter; shared code must not assume native
session syntax. Existing backends keep their current identifier format.
OpenCode derives a valid `ses_` ID from the original application attempt.
A provisional first-Send handle may mutate only when its provider-private
repository verifies the exact active creation attempt, source, reserved ID,
accepted creation receipt, immutable settings snapshot and binding detail.
Native metadata alone never grants authority to adopt a conversation.

Forks preserve application ownership while using provider-native ancestry when
supported. Selected-turn identity and provider acceptance must be proven. The
source may stay active, but only provider-persisted copied history and immutable
lineage cross the [native fork boundary](native-fork-lineage.md); drafts,
queued input, pending interactions, and active runtime callbacks do not
transfer. A backend must not synthesize a user message, hidden prompt, or other
model-visible reset instruction as part of fork creation.

Treat exact completed-turn and provider-acceptance snapshots as separate
normalized capabilities and lineage boundaries. A
`completed_turn_inclusive` fork must retain the selected application turn and
revision. A `provider_snapshot_at_acceptance` fork must leave the application
`sourceTurnId` nullable and let one reviewed native operation choose the latest
provider-persisted history at acceptance; never pre-label it as a completed
turn, include unpersisted streaming deltas, or approximate it with replay.
Backend capability projection must make the generic UI choose the snapshot only
where it is truthfully implemented and otherwise choose the authoritative
newest completed turn without silently falling back to an older one. Exact
transcript and agent-tool selectors remain completed-turn boundaries unless
their contracts explicitly change.

A backend that cannot copy history exactly through a completed turn marks that
turn with a bounded user-facing `forkUnavailableReason`. Currently only Claude
does so, for turns without a final answer and turns before its latest
compaction. The turn's fork action shows the reason instead of forking. Only a completed
turn carries a reason, and the normalized projector publishes a change to the
reason alone as a turn revision. The
normalized actor and the backend both resolve `latest_completed` to the newest
completed turn; interrupted and failed turns are not completed. If that turn
carries a reason, the fork fails with it before any provider call rather than
falling back to an older turn. The actor passes the backend turn it resolved,
which lineage records as the source, in the `latest_completed` selection. The
backend fails retryably, with `invalid_state`, when its own newest completed
turn differs, so it never forks a turn other than the recorded one. Pi, Codex,
Claude, and the in-memory conformance backend implement this check; Grok does
not support forks.

A definite fork failure that another fork of the same boundary would repeat,
such as a deterministic history mismatch or an unsupported runtime, sets
`forkRestart: "futile"` on its `BackendError`. The aborted result is then not
restartable, and clients do not offer to start the same fork again.

Recovery must preserve the same distinction. Completed-turn forks may be
adopted from exact authenticated parent-and-turn evidence. An acceptance-time
snapshot without a durable provider-turn anchor must remain nonretryable and
non-adoptable unless the backend supplies a separately reviewed uniqueness and
snapshot-boundary proof. Authenticated operation-only discovery evidence must
still quarantine the possible child; dropping that correlation and importing
the child as unrelated would violate application ownership.

An explicit discard removes only the unfinished Sedes child and never repeats
the provider call. It is unavailable once the provider returned the child,
which the normalized recovery reports as `conversationIdentified`; recovery
then finishes the fork locally, and the capability and the fork service must
agree. After an abort or discard, keep an application-reserved child identity
quarantined from discovery. A provider-assigned child has no reserved identity,
so the recovery reports `forkChildIdentity` and discard wording must not
promise that such a child stays hidden.

A backend without reviewed native fork semantics must report unsupported. It
must not approximate a native fork by replaying history as fresh user input.
Fork fidelity must account for provider-history leaves the backend cannot copy,
especially attachments, file-history snapshots, instructions, and settings.
Do not advertise a checkpoint after an invisible or uncopyable leaf.

## Execution environments and files

### Owned backend processes

This is a server-private execution contract. Give each independently managed
Unix backend launch a private process group. Use the shared owned-process
channel for stdio and its probe helper for noninteractive probes. For a
specialized launcher, use the same
[process-group lifecycle](../../src/server/runtime/owned-process-group.ts).
Capture the direct child synchronously, verify the leader and group, and
observe exit independently of inherited pipe descriptors. Keep provider
interrupts, query cancellation and protocol shutdown first. Bound graceful
waiting, signal remaining group members with TERM and then KILL as needed,
reap the direct child and confirm group retirement. Preserve final output
within a bounded drain. Revalidate signal authority after delays. Never adopt
a leaderless group from its saved number. A signal sent or the leader exiting
alone cannot release a lease.

The provider manages its own internal tools. A child that leaves the managed
group may survive a crash or forced stop, including an active shell command.
Do not discover or signal arbitrary descendants by environment, account,
executable name or ancestry. Unrelated denied process reads cannot veto
cleanup. Keep targeted provider identity checks and artifact retention
separate. Apply these rules to local owners and persistent Unix sidecars.

| Backend | Launch and recovery boundary |
| --- | --- |
| Codex | Owned version probe and stdio app-server have separate groups. Keep native-store exclusion, Windows Jobs, and managed TUI controls. External app-servers remain attachment-only. |
| Native Pi | Use the channel for probes and RPC. Preserve the independent session writer fence. |
| Pi SDK | The SDK runs in process. The optional isolation worker and remote workspace shell jobs have separate owners. Preserve job cancellation, receipts and writer locks. |
| Claude | Cover the managed worker and each independently registered CLI group, including probes. A dead worker cannot settle its CLI groups. |
| Grok | Shared probes and ACP on the local host only. |
| OpenCode | Separate Linux version and server groups under both the runtime lease and, when remote, the service ledger. Check the real server PID, executable, store and endpoint. External HTTP only owns the attachment. |
| Antigravity | Use the stdio lifecycle for ACP and account probes. Its history reader runs in a worker thread. |


### Durable sidecar admission

Account for every sidecar-owned OS process before launching it. A new
launch path needs durable evidence, or an explicit pre-launch marker that
blocks automatic same-boot replacement. Audit new actions inside an existing
runtime operation even when its outer capability name and version stay the
same. Audit every new or version-bumped runtime capability against
`src/server/sidecar/sidecar-runtime-launch-coverage.ts`: enumerate its exact
audited operations, or document why they require the uncovered-operation fence.
Test the current exported operation descriptors and keep unknown operations and
future major versions fenced. Provider stores shared across hosts
need their own ownership proof. Keep the evidence scoped to the installation,
tenant, principal, execution environment and exact service incarnation.
Bind the complete outstanding launch inventory to that owner and target
lifetime. Durably arm before spawn, recheck admission after asynchronous
work, and record the private leader while its PID is pinned. Compact completed
entries only after verified cleanup or a proven no-spawn. A worker with its
own managed launches needs a separate predeclared inventory. Prove the writer
group ended before inspecting that inventory. The same read-only proof runs
in bootstrap and the artifact-independent SSH command. Only the startup-lock
holder may publish a retirement receipt after rechecking the descriptor.
Require a complete, current inventory and absence of every recorded group
(or positive evidence of ID reuse). Missing identities, older formats,
unsupported launches, ambiguous groups and inaccessible evidence fail closed.
Do not interpret carrier loss as a service stop.

Retiring an OS owner grants no authority to acknowledge, abandon or resend a
provider operation. Reconcile uncertain work using its original receipt and
the backend's native evidence.

Backend connectivity and workspace file access are separate capabilities of an
execution environment. A working SSH carrier does not imply file access, and a
Files sidecar does not imply a provider transport.

Sidecar stream consumers may drain buffered data after receiving a validated
terminal. Replenishing credit on that exact completed registration is a no-op;
unregistering an unfinished stream still rejects later credit. A retired handle
must neither credit nor unregister a replacement using the same stream ID.
Preserve byte, sequence, and terminal validation. This shared transport rule
applies to Pi SDK workspace, native Pi,
Codex, Claude, OpenCode, and Antigravity remote operations; Grok remains local-only.

A consumer that gives up on an unfinished stream whose producer may still send
retires it instead of unregistering it. The peer then keeps the registration
until the producer's terminal or session close, validates the remaining frames,
grants their credit back, and drops them, so a late frame is never
protocol-fatal; the stream ID cannot be registered again meanwhile. The peer
never evicts a retired stream, so consumers bound retirement through admission:
runtime bodies refuse new offers while 64 expired bodies still drain. Terminal
frames and retired-stream credit wait out outbound-queue congestion rather than
being dropped. A request that creates a remote resource passes
`onLateSuccess`, so a success that crosses its cancellation or deadline still
releases that resource; the Files watch open does this.

Environment availability may aggregate independent, typed backend and
operations-carrier observations only at the execution-environment scope. Keep
backend scopes exact; never invent a synthetic backend identity for shared
sidecar evidence. Serialize publications across sources, fence them by the
current environment revision, let any current positive source win, and reserve
negative sidecar evidence for transport-shaped failures. Lazy sidecars validate
on first use rather than through an automatic startup probe, and deliberate
idle retirement or shutdown is not negative availability evidence. Before the
first observation, a configured lazy SSH environment remains admitted for the
foreground operation that can validate it, and its internal not-yet-validated
diagnostic is not presented as a user-facing failure. Only a genuine negative
observation makes the environment unavailable and blocks foreground work.
Persist an accepted availability transition before publishing it, but hand the
application-snapshot refresh to its owning boundary instead of synchronously
joining it. Target health is read during snapshot capture and may itself emit
availability evidence; awaiting a replacement from that read would re-enter
the same serialized publication and deadlock application snapshot capture.

Resolve executable, endpoint, secret, PTY, and filesystem authority inside the
same execution namespace where each operation runs. Host paths and credentials
must never be reused for an SSH or future container environment.

Normalize execution-host tool output with that host's path rules before
comparing it with canonical filesystem identities. Git's Windows porcelain
paths use forward slashes; search-result paths become forward-slash relative
protocol paths only at the host boundary. Keep caller-supplied canonical-path
validation strict. Regular-file admission must reject final symbolic links on
Windows as well as POSIX, with opened-file identity checked across the open.
These shared workspace operations apply independently to all compiled backends.
Native owned-executable lookup also serves Codex and Grok;
Windows suffix handling does not expand Grok's supported platforms. Pi and
Claude SDK execution and OpenCode's service connection retain their existing
startup contracts.

Code-owned Windows PowerShell helpers must resolve modules only from that
Windows PowerShell installation's built-in module directory. Inherited
PowerShell Core or user modules must not supply native identity, ACL, or
process-control commands. This restriction belongs to the helper process;
preserve the explicitly supplied environment of provider children.

Persistent sidecar ownership is environment-scoped under the exact installation,
tenant, and principal. One configured SSH environment identifies one
single target lifetime at a time: management, bootstrap, and daemon invocations
enter the same stable PID and time-namespace context, and target replacement
retires the prior instance. There is no container detector, host-mount requirement, or shared
service identity across concurrently live targets.

Bootstrap and artifact-independent management use the same target-local
lifetime identity: host boot ID, own PID namespace, namespace-init start time,
and exact boottime offset (canonical seconds plus nanoseconds). Verify that
`/proc` is procfs and its self `NSpid` contains exactly the current process PID,
so an ancestor process view cannot masquerade as the target. The active and
child time namespaces must match before reading `timens_offsets`, since that
file describes the child namespace. Only absence of all three time-namespace
proc entries establishes a kernel without that feature and a zero offset;
partial absence, denied reads, malformed offsets, or changing observations fail
closed.

A changed boot or PID namespace establishes target replacement under the
single-target contract. Within the same boot and PID namespace, compare exact
boottime offsets before any process timestamps: even a sub-tick offset change
must hard-fence every path, including stopped descriptors and startup locks.
With equal offsets, a changed init start time establishes replacement despite
kernel reuse of a namespace inode number. A missing supervisor in an unchanged
target lifetime never proves all children exited. Old or invalid descriptor
shapes fail closed.

Recorded-process matching checks boot/start time before ptrace-gated namespace
links; a matching but uninspectable process requires recovery. A stopped-daemon
or startup-lock zombie owner can retire only when its thread group is fully
exited. Startup-lock reclamation must pin the inspected directory inode before
unlinking its owner, so a delayed reclaimer cannot remove a new contender's
lock. See [SSH target restart recovery](../operator/operations.md#ssh-target-restart-recovery)
for the operator contract and one-time old-record cutover.

This ownership mechanism is shared by Codex and Claude persistent runtimes
and remote workspace operations. Grok remains intentionally unsupported for
remote execution and never acquires sidecar ownership through a fallback.

A live caller recovering a persistent workspace shell must inspect the exact
existing shell identity rather than replay its launch. A running result keeps
that caller pending under a finite budget derived from the original command
deadline plus bounded cleanup/recovery time. Reacquire only current authorized
carriers and revalidate recovery authority throughout the wait; explicit
environment disconnect or configuration revocation stops automatic recovery
even when a carrier lease remains held. Carry cancellation to the same shell
after reconnect, and require terminal evidence before claiming completion or
cleanup. Concurrent automatic recovery operations share one controller with
independent leases, so one caller cannot disconnect another by cancelling its
wait. Fence stale callbacks and release the original operation lease and all
failure-path recovery leases on settlement. A successful completion may retain
its completing carrier solely for receipt acknowledgement, bounded by the
cleanup allowance. Release it on acknowledgement or expiry without discarding
an unacknowledged receipt.

Retained output recovery must track delivered byte offsets separately for
stdout and stderr, consume only unseen retained bytes, and await output
consumers before terminal settlement. Mark actual gaps or truncation explicitly.
When separate retained prefixes cannot prove their original stdout/stderr
interleaving, conservatively mark combined recovery incomplete even if every
byte is retained. Exact single-channel recovery remains complete; a carrier
disconnect alone is not proof of missing output. Missing receipts,
sidecar death, revoked recovery authority, and budget exhaustion remain unknown
outcomes, never rejection evidence or permission to rerun a command.

Pi SSH workspace Bash implements this recovery while its local SDK turn remains
alive. It does not resume Pi turns after main-daemon restart. Direct-local Pi
is unchanged; isolated Pi shares the shell adapter but may inspect only its
original ephemeral worker session, with no replacement or host fallback.
Codex and Claude keep native provider execution and their backend-private
persistent-runtime recovery; Grok keeps local execution and unsupported SSH
admission.
This server-private recovery introduces no settings or normalized browser
contract. See [Remote Pi workspace tools](pi-remote-workspace-tools.md).

An executor adapting provider-facing semantic paths to a workspace-relative
wire protocol must translate root requests and contained absolute paths before
serialization. Interpret semantic prefixes once, using execution-host authority
for home expansion; wire path segments remain literal. Keep canonical and
symlink containment checks on the execution host. Validate this boundary with
provider tool calls and the real wire schema, not only a mocked executor.
Pi SSH and isolated Pi implement this adaptation with the SSH account home and
fixed sandbox home respectively. Direct-local Pi and the native Codex, Claude,
and Grok tool paths do not consume this adapter.

Local UDS assurance may use local ownership, mode, link, and parent-directory
checks. SSH UDS authority is different: the configured OpenSSH alias and remote
StreamLocal destination are operator authority, while Sedes owns and verifies
the local private forward. Do not claim a remote `realpath` or `stat` proof that
the SSH carrier does not perform.

Workspace Files always resolves against the exact workspace environment and
its provider. No local fallback is permitted when remote capability is absent
or unhealthy. Supplemental roots, opaque file URLs, compare-and-swap writes,
and link-only results follow [Workspace Files](workspace-files.md).

Git-linked worktree roots are Files-provider topology, while the preferred
linked worktree is first-class thread application state; neither is
conversation-backend state. Discover worktrees only from the stable canonical
Primary root's own Git metadata; never infer them by scanning sibling
directories or by importing a provider's session CWD. Local and remote
providers must return the same bounded, canonical identity and Primary-relative
provenance contract, while the application persists only scoped opaque root
IDs and a principal/thread preference. The preference may change Files,
Compare, and relative chat-file resolution, but it must never change a
provider, agent process, or terminal CWD. Reconcile deletions and clear
preferences only after a successful complete discovery. Failure or truncation
must retain the last admitted topology, and path reuse must never resurrect a
tombstoned root ID. Browser and agent mutations accept an opaque linked-root
ID, not a path or caller-selected environment.

Treat broad filesystem enumeration as explicit bounded work. Interactive Files
browsing lists one directory's immediate children and loads descendants only
on expansion. If a complete-tree operation is offered, require an explicit
user action, propagate cancellation through every transport, and page one
retained bounded snapshot; a continuation must never repeat the traversal.
Keep this behavior in the shared Files engine so local and remote providers
have identical containment, exclusion, truncation, and cursor semantics. Do
not run Git discovery or status merely to render the Browse tree.

Exact file download is a separate descriptor-backed operation, never a reuse
of bounded preview bytes. Require the caller's displayed revision, reapply
root, path, sensitivity, no-follow, containment, and regular-file checks, and
hold both root authority and the opened descriptor through transfer cleanup.
Stream with bounded memory, backpressure, cancellation, and an explicit size
ceiling. A provider must retain the final bounded chunk until descriptor
identity and revision are revalidated, so a changed or truncated source cannot
complete with the advertised length. Remote workspaces require an equivalent
versioned sidecar byte stream and must never fall back to a local path.

A sidecar reached through SSH or an approved outbound connector contributes
only the exact configured operation providers:
directory browsing, Files/Compare, workspace tools/context, attachment
staging, or agent-tool CLI relay. Document each provider's authority,
lifecycle, idempotency, and sent-unknown behavior. Never start an unconfigured
provider or silently fall back to local execution.

Pairing and authentication are separate boundaries. Resolve the tenant and
principal on the server, then bind the durable connector identity to one
immutable environment. Hostname, address, account, and comparison code are
observations, never principal authority. Approval and revocation commit with
configuration and scoped mutation receipts. An IP change does not replace an
identity; revocation removes access without claiming remote process cleanup.

The shared sidecar owner and client session use a transport-specific provisioner
for installation, management, and byte-stream attachment. A provisioner returns
the installation actually serving the connection, including the execution
account's resolved paths and release. Never reconstruct those paths on main or
substitute a newly staged release for an older compatible daemon retaining work.
Outbound runtime tickets are single-use and fenced by current principal,
pairing revision, configuration fingerprint, and control-connection generation.
Losing control revokes current execution admission immediately; a reconnect
establishes fresh tickets and reattaches retained resources. Keep lifecycle
preference changes out of the configuration authority fingerprint so a command
does not invalidate its own management channel. HTTP/WS and HTTPS/WSS follow
the configured origin; pairing must not introduce a TLS-only assumption or an
implicit authentication claim.

Windows local operations must prove the same authority using Windows primitives.
Files and workspace tools validate canonical paths against the open handle's
volume/file identity, reject missing identity evidence, and check directory
type and reparse-point replacement explicitly. Browser absolute-path contracts
must admit normalized Windows paths without allowing device namespaces or
alternate data streams. Attachment staging creates private directories with
Windows ACLs and verifies owner, inheritance, and access entries; a POSIX mode
check or a blanket permission-check bypass is not an equivalent boundary.
Batch ACL evidence must preserve each request's exact path and operation under
the installed Windows PowerShell 5 runtime, including singleton arrays and
Unicode paths. Parse JSON arrays without nesting pipeline output and emit
UTF-8 evidence; retain exact result identity, current-owner, and ACL checks.
Exercise this contract with native filesystem fixtures, including a mixed batch
and rejection of an actual foreign owner, rather than only mocked JSON output.

Owned Windows stdio processes require a Job Object whose ownership survives the
root process exiting. Assign the process to the job at creation, retain
kill-on-close ownership, and confirm all job processes have exited before
reporting cleanup success. Parent-PID liveness and a successful signal request
are not cleanup evidence. Keep supervision control separate from provider byte
streams, authenticate it, and fail closed if its completion evidence is lost.

Keep standard Windows account variables in an owned provider's explicit launch
allowlist when its supported subprocesses require them. Resolve them on the
execution host, canonicalize case-insensitive names, exclude ambiguous or
malformed values, and preserve explicit startup-overlay precedence; never
inherit another host's account, arbitrary credentials, or loader controls.
Codex implements this for owned runtimes and managed TUI launches. Pi's
existing account environment is unchanged; native Windows Claude and Grok
remain unsupported, and OpenCode remains Linux-only. Provider startup failures
can use existing normalized notices without treating an informational advisory
as a transcript mutation; bind notices to the exact thread and generation and
keep raw provider diagnostics private.

These local filesystem and attachment primitives are shared by Pi, Codex,
Claude, and Grok through execution-environment providers. They do not expand
provider runtime availability: ordinary local Pi and owned Codex use their
existing admitted paths; Pi isolation still requires Linux/Bubblewrap, and
native Windows Claude worker and Grok runtime paths remain explicitly
unsupported by their existing platform guards. SSH sidecars retain their
Linux-only filesystem contract and never substitute Windows host operations.

An application terminal is likewise an execution-environment capability, not
a conversation-backend capability. Resolve its thread, workspace, environment,
initial CWD, and tenant/principal scope on the server. Do not introduce a fake
backend instance, import provider-native identifiers into its browser contract,
or make the presence of a Pi, Codex, Claude, Grok or OpenCode runtime a prerequisite.
The initial CWD is a launch location, not a filesystem sandbox.

Every environment provider must give `interactiveTerminal` an explicit
implemented or intentionally unsupported disposition. Local and remote
providers implement one normalized process contract for bytes, resize, input
delivery classification, exit, and an explicit termination effect. Local End
requires bounded process-group cleanup; SSH Disconnect and remove requires
verified closure of the dedicated owned carrier and makes no remote-process
cleanup claim. Persist these distinct completion evidence types independently
and match them to the resource's immutable provider-derived termination effect
both during deletion and restart recovery. Never infer carrier closure from a
signal request, timeout, or synthetic failure. A remote
provider requires the exact configured and negotiated Sidecar
`interactive_terminal` capability and revision. Missing, stale, unhealthy, or
wrong-environment capability fails closed before process creation and never
falls back to a local PTY.

Shell exit does not prove that a native PTY has released its owned resources.
Windows terminal providers must use the public PTY cleanup API on natural exit
as well as explicit termination and early-output rejection, sharing one cleanup
attempt and retaining failures in the normalized exit result. A cleanup failure
must never yield `cleanupConfirmed: true`. Do not signal an exited POSIX PTY
merely to release Windows-specific resources. Exercise native Windows child
completion so a retained worker cannot pass solely on the shell's exit event.

Keep terminal resource and panel lifecycles separate. Server-owned metadata,
history, process incarnation, actor, admissions, and controller lease retain
tenant/principal/thread/environment scope. Browser-owned panel instances and
viewport state only reference a resource. A viewer disconnect must not stop a
process; server or owned-transport loss must publish truthful interruption
rather than implying durability or respawning. See
[Application terminal resources](terminal-panes.md).

Within the current single principal, an explicit controller claim must
atomically demote the prior controller and advance its fencing epoch; control
transfer must not depend on a release action from another client. Bound fresh
attachment work with a verified server checkpoint and ordered suffix. When the
terminal itself emits `CSI 3 J`, apply it before advancing the restore floor so
erased scrollback cannot reappear on another client. Keep local panel close,
explicit End, and process-originated terminal lifecycle distinct: close only
detaches; End waits for its effect's required evidence and then deletes resource history;
natural exit, failure, and interruption retain verified restore state for
inspection.

## Agent tools and managed terminals

Provider teardown must await provider-native extension cleanup before
invalidating contexts or releasing execution authority. Pi implements this
through its native shutdown event for temporary and retained SDK sessions.
Codex, Claude, Grok, and OpenCode retain their existing owned-runtime shutdown
contracts; this Pi event is not part of the normalized backend protocol.

Keep saved grants distinct from current runtime eligibility. Every compiled
backend contributes read-only eligibility for the exact thread and presentation;
rendering that state must not launch or acquire a provider. Unknown runtime
authority and archived threads remain unavailable without erasing saved grants.
Codex and OpenCode require immutable verified native-creation provenance matched
to the current scoped binding. Force reset abandons the input operation, not
the verified creation identity. Fresh Codex create/fork admission checks its
exact active operation before a binding exists. Pi, Claude and Grok retain
their existing source and presentation rules. Repairs must validate retained
backend evidence, preserve abandonment receipts, and never replay input or
change the thread's lifecycle as a side effect.

Managed CLI eligibility uses the granted, handshake-verified tool endpoint;
the reverse Sedes tool relay is not part of the sidecar's forward operation
inventory. Preserve that evidence through idle retirement and refresh it on
normal reconnection, while continuing to deny disconnected or ungranted
hosts. Codex and Claude use this endpoint check for their tool presentations,
and OpenCode uses it for CLI tools. Pi Native tools and local Grok tools retain
their existing eligibility rules.

Agent tools use the normalized, principal-scoped contract in
[Agent tools](agent-tools.md). Eligibility is checked at execution time against
the current thread, backend generation, effective policy revision, and tool
capabilities. Exact-ID exposure and the two
`resourceScope` flags are independent. Every canonical tool declares resource
authority; shared admission derives source project/environment and either
filters a collection or denies an explicit outside resource. No application
access approval is requested. Provider-native permission handling remains
private to the backend. Named policy sets and their Account → Environment →
Backend → Agent → Thread selections resolve to independent creation snapshots
for all seven compiled backends. Preserve exact flags, IDs, presentation and
the current applied-set association across forks and same-settings copies.

Auxiliary tool runtime availability must be read when building execution
catalogs and admitting invocations, rather than copied at server startup.
Enabling, disabling, or repairing research in Settings must update both paths
without a restart. All compiled backends use the same canonical
availability check; an existing grant does not override an unavailable runtime.

Model-visible tool media is a separate closed `modelContent` array on a
completed canonical invocation, never an oversized base64 string in ordinary
JSON output. Validate the canonical `AgentToolOutput` class, declared output
schema, declared `outputMediaTypes`, media bounds, and total response budget before exposing any result.
Pi and MCP adapters preserve native PNG blocks alongside JSON metadata;
CLI materializes images in private local temporary files and emits their path
and byte size in an explicit JSON envelope; an ordinary shell consumer receives
text and can open those files with its image tool. Cancellation must suppress the complete result, including all
media. Version the strict local and sidecar transport contracts when adding
new result shapes; stale peers must fail closed rather than discard media.

Environment discovery is filtered to the thread's admitted environment scope.
Directory responses expose no routes, credentials, hosts or topology. Each
compiled canonical operation must have an explicit source-only,
public-information, directory, neutral, direct-resource, scoped-query or
scope-transition disposition; omission fails closed. Keep query filtering in
shared application/repository paths before limits and cursors. Scope admission
must not depend on a provider-native tool-name convention.

Every accepted Sedes tool invocation retains its source application runtime
through completion or cancellation. Source-generation replacement aborts that
work; recheck admission after acquiring the runtime lease. This execution lease
is independent of the current-user proof required for client-control tools.
Removing application access prompts does not remove provider permission
handling or the turn-bound identity of client actions.

CLI presentation receives an opaque, unguessable, restart-safe thread source
reference—not a caller-selected thread ID. Resolve it beneath server-derived
tenant/principal authority and re-resolve the thread's current workspace,
environment, backend, inventory, and policy on each request. The reference is
stable across runtime replacement and grant changes; it does not encode the
granted tools or a provider turn. Bind each reference to exactly one ingress transport so local HTTP
and the managed sidecar relay cannot accept one another's capabilities or
alternate source claims, and to exactly one presentation, CLI or MCP. Derive
the calling adapter from the resolved reference, never from a request field,
so the CLI and `sedes mcp` share routes and relay frames without either
satisfying the other's surface. The remote relay uses only the
strict `agent_tools_cli@9` contract advertised for the enabled
`agent_tools_cli` capability; unsupported or stale versions fail closed.
Discovery may retain a bounded transport deadline, but invocation
must propagate caller abort without imposing an additional transport execution
deadline on admitted work.

Sidecar CLI callback endpoints remain private to the execution runtime. Unix
uses an owner-only directory and socket with inode-checked retirement. Windows
uses one incarnation-scoped named pipe and a random 256-bit TLS PSK; its exact
`npipe://./pipe/sedes-agent-tools-<sha256>#<capability>` endpoint binds the pipe
name to the capability digest. Never accept arbitrary named pipes or disguise
Windows paths as Unix URLs. The private fragment must never enter browser
contracts or logs. Authenticate and encrypt the named-pipe stream with the
PSK-only TLS cipher before transmitting source references or tool frames;
a pipe name alone provides neither privacy nor peer identity. Bound pending
handshakes, admitted clients, and frame deadlines, and close all of them when
the ingress retires. TLS admission must complete before an invocation reaches
the potentially uncertain delivery boundary. This local transport leaves
backend tool eligibility unchanged: admitted native Pi, Codex, Claude, and
Antigravity use the relay over SSH or outbound connections. OpenCode uses its
qualified private tool relay. Pi SDK remote CLI and remote Grok remain unsupported.

When adding canonical tools or catalog groups, validate the complete canonical
catalog against the CLI transport schema and render individual root help from
it. A group omitted from that schema can reject the entire discovery response,
including help for unrelated tools. Partial service fixtures do not cover this
integration boundary.

Execution-management tools call the existing scoped configuration, lifecycle
and policy services; they do not create a second provider management path.
Pi SDK, native Pi, Codex, Claude, Grok, OpenCode and Antigravity share these
definitions through their existing admitted tool presentations. Keep each
backend's configured topology, startup-variable support, identity restrictions
and lifecycle action inventory authoritative. Grok Native/remote execution
and Pi SDK remote CLI remain unsupported. New management grants are exact-ID,
thread-agent-only and default-off. Scope resolution, source-route protection,
revision checks and retained receipt authority apply before mutation and replay.
Policy-set/default administration may author broader future policy under its
separate grant; assignments to threads, Saved Agents and templates remain capped
by the caller's applied policy.

Typed configuration edits preserve omitted nested settings and variable/
connection entries. Authorized environment/backend detail reads expose exact
configured literal values, while secret references remain unresolved. Lists,
mutation receipts and diagnostics omit variable values. Never rebuild a full
document from a partial output or return the private full-configuration receipt.

Agent-tool presentation is an orthogonal `{ surface, mode }` contract. Every
backend/environment disposition must enumerate supported modes beneath each
supported `native` or `cli` surface. `progressive` means compact discovery plus
generic invocation; `individual` means one named native tool or typed CLI
command per granted operation. Capability metadata, Saved Agent resolution,
thread persistence, browser controls, environment construction, and runtime
adapters must all preserve the same exact pair. A selector with one supported
value may be hidden, but the value remains explicit policy. Never flatten the
pair into compound enum values, infer an unsupported pair, or fall back across
surface or mode when admission fails.

Each backend's Native surface has exactly one mechanism: Pi SDK tools in the
Sedes process, managed-companion tools for native Pi, the stdio `sedes mcp`
server for Codex, Claude, and Antigravity, and the shared stdio `sedes opencode-mcp` bridge
on OpenCode's execution host; Grok has none.
Admission maps the calling adapter against the thread's backend
kind, so one backend's mechanism can never satisfy another's Native
presentation. A provider-launched MCP server receives its reference only
through a channel proven to expose it no more widely than the CLI environment
does: Codex's per-thread server `env`, Claude's query environment behind a
placeholder in the argument-borne MCP config, or Antigravity's per-session ACP
MCP server environment. Keep the provider's MCP permission
controls in force, derive tool hints only from declared effects, and never
write operator provider configuration.

A provider that shares MCP clients across sessions must not receive a fixed
thread reference in that shared client's environment. OpenCode uses a private
runtime/location channel credential, a supervised lifetime stream, and native
per-call session metadata. Resolve each call independently to one currently
admitted Sedes-created root and derive its canonical source on the server;
never mutate a connection-wide source from the last call. Imports, native
children, unknown sessions and retired bindings fail closed. Expose only the
fixed discovery/read/action gateway catalog until session-specific catalog
isolation is proved. Credentials stay in the bridge child's environment and
private headers; they do not enter native config files, browser contracts,
ordinary thread credentials or logs. Both owned and external OpenCode support this Native/Progressive mechanism
locally and on persistent SSH/outbound Linux hosts; Native/Individual remains
unsupported. Runtime registration uses fresh absent names,
does not overwrite or retire foreign entries, and revokes only its own bridge
channel on shutdown. Failed native inventory rows may remain until daemon
restart; application authorization never depends on their apparent readiness.

A resident execution host must capture a reverse tool call's native input and
observation position before awaiting source resolution. Main catches up to that
exact cut before checking current-user proof for client controls; a later user
input cannot lend an earlier native-only call that authority. Use the canonical source/policy facade,
with a private provenance envelope, for local and all remote carriers. Retained
recovery may borrow an existing normal carrier without replacing the carrier
that carries the reverse call. Promotion can change controller epoch only after
validating the same service, runtime and native identity; invalidate old ports.
Host routes outlive main presentation. Detached tools fail unavailable and lost
sent results remain uncertain; no buffering or replay. OpenCode implements this
private provenance path. Pi, Codex, Claude and Grok retain their own existing
source and provider-permission contracts and do not consume OpenCode stamps.

Compiled backend modules may map known private runtime failures to bounded
normalized Settings guidance through `runtimeDiagnostic`. A lazy module runtime
may contribute its current safe diagnostic through the same-named read-only
runtime method; inspection must not start a provider to obtain that message.
Sequence asynchronous health observations and clear the diagnostic after a
new successful observation. Raw native messages,
paths and credentials must not escape. OpenCode uses this for host/store recovery
and missing platform/runtime capability; Pi, Codex, Claude and Grok keep their
existing generic runtime diagnostics. Configuration projections obtain release
identities from the installed catalog, without a second list of providers.

For managed CLI presentation, inject `SEDES_AGENT_TOOL_CLI_MODE` only after
stripping its ambient value. The variable is a presentation hint available to
the agent-controlled process, not an authorization boundary. Catalog/help and
every invocation must re-resolve the current server-owned grants and policy;
adding or removing a grant through the UI changes subsequent discovery and
authorization without trusting or rotating the environment hint.

Provision the CLI environment for an eligible CLI presentation independently
of the master enable flag or selected IDs. For unchanged CLI surface/mode,
allow revision-checked edits to enablement, exact IDs, and resource scope
during active turns and queued input without retiring the runtime. This shared
application-policy path applies to local Pi SDK, local and persistent-sidecar
native Pi, local/Sidecar SSH Codex and Claude,
local Grok, and qualified Sedes-created owned OpenCode roots locally or on
SSH/outbound Linux hosts; Pi SDK remote/isolated CLI, Grok SSH, and external OpenCode
CLI remain unsupported. OpenCode reconstructs an immutable per-root shell
environment independently of its shared MCP channel and gates native child
execution when that environment cannot be preserved.
Removed authority blocks subsequent admission, not work already admitted.
Revalidate current scope at admission and before execution. Native-tool policy changes remain idle-only.

A bound thread's provider process or session may capture environment and tool
presentation only at establishment. Therefore an idle presentation-policy
change must prove the complete normalized thread runtime retired before the
policy commit; the next attach reconstructs provider-private state from the
new policy. Apply this invariant uniformly to all compiled backends.
Never update durable presentation while retaining a provider runtime with the
old mode, and never fall back to another surface when retirement is busy or
cannot be proved.

For providers that cache tool definitions, verify both additions and removals
from an already populated catalog in the first model request after a policy
edit. Querying the provider's tool status or invoking a tool first can trigger
discovery and mask a stale catalog.

Retirement must not leave open clients with the old saved policy revision.
Publish the principal-scoped saved policy independently of provider residency,
using the latest retained projection for unrelated fields and ignoring captures
older than its policy revision. This application-owned update must not acquire
a provider runtime or restart a stopped or archived thread. All compiled
backends share this rule; the next attachment applies the saved presentation.

Durable transitions from an earlier flat presentation contract belong in a
one-time migration, not a runtime compatibility parser. The historical `cli`
value maps to CLI/Progressive, while `native_progressive` and
`native_individual` map to their corresponding Native pairs. Do not accept the
old strings in normalized APIs, repositories, provider adapters, or Saved
Agent JSON after migration.

Every backend must record an implemented or intentionally unsupported
disposition for Saved Agent configuration/resolution, agent-tool presentation
surfaces and modes, local/SSH transports, and skill catalog or filtering
behavior. A
copied Saved Agent policy becomes independent thread state. Its environment
rule remains relative to the new thread's selected environment and cannot
exceed the current target or installation ceiling.

The normalized `thread.messages` active-turn projection is based only on
ordinary user and assistant items already marked `completed` inside the current
`in_progress` turn. Item completion means that item's text is final and will
receive no more deltas; it does not mean the turn succeeded, settled, or is
idle. Preserve stable normalized item IDs. Exclude streaming, failed, and
interrupted items and all reasoning, tool, command, file-change, plan, notice,
image, and provider-private message phases. A fresh read must capture active and
settled projections from one actor snapshot; continuation reads must omit live
state and remain fixed to their settled-history boundary. The active window is
the newest bounded tail, does not consume settled-turn page size, and shares the
overall output byte bound.

Reads anchored to a sent operation require exact normalized input attribution
and chronological item order on its consuming turn. A provider that cannot
prove that boundary cannot return an anchored transcript. Unfiltered reads
retain their normal availability.

All compiled backends implement the message projection through their existing
normalized item lifecycle. Pi completes assistant messages on native
`message_end`; Codex emits normalized completion when a native streaming item
terminalizes; Claude emits completion when a projection delta changes an item
from streaming to terminal; and Grok projects every completed visible text
block while retaining the last non-user block as streaming until later history
or terminal evidence makes it final. OpenCode reconciles native text state with
authoritative history and terminal evidence, retaining unfinished text as
streaming until that evidence is available. None exposes provider-native deltas or
identifiers through this contract.

Managed terminals require both backend-native lifecycle support and explicit
environment capabilities for an executable, endpoint, secret handling, PTY,
and bounded cleanup. PTY support alone is insufficient. Admission is tied to a
server-derived normalized thread and runtime generation. See
[Codex managed TUI](codex-managed-tui.md) for the current provider-specific
implementation.

### Thread resource scope

Agent tool policy uses `resourceScope` with required booleans
`allowOtherEnvironments` and `allowOtherProjects`. They are independent limits,
not interactive approval modes. All compiled backends share the same admission:
lists intersect requested scope, and direct outside IDs fail without a prompt.
Global resources and Saved Agent definitions retain their explicit shared
account classification; project documents are shared project records. With
other environments disabled, project resources require an active location on
the source environment, including shared Tasks and Workpads. Page and worktree
source-only restrictions remain narrower than this policy.

Resolve the source project from its current location on every request, bind
mutable scope facts and revisions into grants/continuations, and recheck exact
resources before side effects. Collection implementations must apply trusted
project and environment filters before SQL pagination and data materialization.
Thread-created child/Agent policies cannot increase the parent's tool set or
scope. Principal Tool clients retain their independent environment allowlists.

All seven backends use the same principal-owned thread creation records and
Group memberships. Automatic grouping must check the initiating thread's
grants and commit with the draft. Use the initiating thread as main for a
new Group and preserve the saved main for an existing Group. This is a
principal-owned sidebar preference independent of provider parentage,
delegation, and the default thread. Creator discovery must enforce visibility
of the creator separately from visibility of the child, including when
filtering before pagination. Group membership never grants access.

When a thread agent calls `thread.create`, Sedes also sets playback to Off
in the draft transaction, independent of Group grants. Advance the owner's
playback revision in that transaction and notify clients after commit.
Later sends and callbacks must preserve user edits and resets.

Named sets, scope defaults and selections are principal-owned. The effective
policy is resolved and fenced transactionally at creation, stored as independent
thread state, and copied intact by user forks. Agent and Tool-client forks
must additionally prove that the copied policy is a subset of the caller's
current authority before reservation commits. Policy metadata names and IDs
describe the current snapshot, not live authority. Applying a set validates its
scoped ID, revision, exact tools and access flags transactionally; custom tool
or access edits clear its association, while presentation-only edits retain it.
Saved names and revisions survive later set edits or deletion. Missing selected
sets fail closed at creation; existing thread snapshots remain usable after set
deletion. This shared application path applies to all compiled backends without
changing their provider protocols or tool admission.

Workpads are application-owned Markdown documents, revision history,
attribution, and user drafts; providers receive only normalized canonical tools.
Pi native/CLI, Codex and Claude CLI/Native MCP, Grok CLI, and the admitted
OpenCode Native MCP/owned CLI paths are
implemented through the shared source-scoped facade. Tool clients use the same canonical operations
with their environment allowlists. Workpad history is authorized from current
scope, not historical scope. Admission binds current resource identity/revision;
document updates additionally check the expected revision atomically. Backend
adapters must not introduce provider-specific Workpad storage or bypass these
checks. Unsupported tool transports remain explicitly unavailable.

HTML pages are application-owned immutable revisions. Only an authenticated
source invocation may capture an active actor's exact turn and item anchor;
provider-authored tool text is never proof of publication. Join scoped page
metadata to that anchor when projecting live or historical provider state,
without mirroring the provider transcript. Optional page items must fit the
existing item and byte bounds; excess pages remain available in the Pages list.
Prepare publication metadata once per repository read and reuse native
incremental byte accounting during streaming. Apply the final snapshot limit
after including application state and fork metadata. The event hub retains a
structurally shared source view and fits optional pages against its complete
envelope, updating byte counts from changed fields rather than serializing
retained native text. If capacity changes alter visible page membership,
publish an authoritative snapshot reset so all item and turn references agree;
later source events must not resurrect omitted pages. A reset within the same
generation preserves runtime notices. It also preserves the last actual
capability revision and run state when the capability document identity is
unchanged. That identity includes run state, thread revision, and all capability
authority inputs, so a fresh authoritative composition can advance the fences
without mistaking a presentation reset for refreshed controls.
Presentation turn revisions include visible pages;
fork capabilities and `thread.messages` retain the native source revision,
derived by subtracting referenced page items. Validate that relationship with
the referenced items in snapshots, history pages, and incremental stores.

Page responses are principal- and thread-owned input, implemented for all
compiled backends through ordinary normalized text delivery and
an authenticated application snapshot. They do not require a provider app host
or MCP Apps. Keep `page.publish` and `page.preview` source contracts unchanged;
the trusted render bootstrap supplies `window.sedes.onSubmit(() => string)`.
Only a deliberate Sedes-owned Send may request one synchronous capture. Bind
the capture to the current frame and request; reject unsolicited, duplicate,
stale, or invalid replies. Arbitrary controls and canvas supply one nonblank
plain-text value bounded to 65,536 UTF-8 bytes. Preview supports registration
but cannot submit. Never persist or expose unsubmitted widget state through an
agent readback API.

The authenticated server derives the owning principal and thread, validates the
immutable published revision, and stamps its saved title and revision. Neither
authored script nor browser-supplied provenance grants page ownership. Freeze
the exact submitted text once before ordinary input admission; busy threads
queue it and never Steer it. Persist its authenticated Page response snapshot
with input so queue dispatch, retries, restart recovery, native observation,
and history hydration preserve its text and identity without rerunning page
code. Keep provider-native history authoritative and join only authenticated
application metadata; provider text cannot invent a Page response card.

Separate capture lifetime from delivery lifetime. Releasing the frame cancels
an unfinished capture, but must not cancel admission or receipt lookup after
text has been captured. Keep the frozen request and outcome at the preview
owner, shared by its inline and expanded frames, so automatic release retains
the same retry identity. A receipt retry needs no live page document. Explicit
preview resets may discard this in-memory record without aborting admission.

The compact expandable user card displays the exact plain text and saved title
and revision; it does not execute HTML, render Markdown, or use a separately
authored summary. Fork history preserves accepted response snapshots, while
inherited pages retain their original ownership and cannot submit from the fork
to the source thread. Audit normalized delivery, queue/restart recovery,
history projection, fork presentation, and wrong-scope rejection for every
compiled backend whenever this contract changes.

Explicit image display uses the same application-publication projection and
native-revision accounting. `image.show` reads through the source thread's
admitted Files service and atomically retains an artifact and immutable display
receipt bound to the scoped request ID, input, exact native binding, and active
turn anchor. Replays return that capture without rereading the source; new
requests create new captures. Check the active turn lease and Files authority
before and after I/O and at commit. Never infer publication from provider text.
Shown images have normalized origin `shown`, remain source-thread-owned across
forks, share the existing item and byte budgets, and are not Pages entries.
The tool returns bounded metadata only, with no `modelContent`; it does not
change provider-generated-image capabilities. Expose it only through already
supported canonical tool surfaces and explicit grants. See
[Explicit image display](output-artifacts.md#explicit-image-display).

Persist only immutable authored content, never a copy of trusted host scripts.
During import, use the already parsed HTML document to compute an insertion
offset and an escaped authored payload. `sha256` and `byteSize` describe the
canonical authored HTML before host code is added. The authored document is
bounded to 16 MiB, its escaped storage representation to 32 MiB, and current
trusted wrapper/bootstrap overhead to 64 KiB. Keep the insertion offset,
publication anchor, and other queried metadata before large text columns.
Rendering an old revision must add the current trusted host code using bounded
string slicing and concatenation, without parsing or re-encoding its authored
payload on each request. Thus security updates protect existing revisions
without changing their authored content, digest, revision, or source text.

HTML page downloads are shared application reads for all compiled backends.
Authenticate and resolve the exact tenant, principal, owning
thread, page, and immutable revision without acquiring a provider runtime or
rereading workspace files. Export the captured authored HTML and embedded
images with a UTF-8 byte-order mark; exclude trusted rendering code, viewport
wrappers, response channels, and transient widget state. The saved descriptor's
digest and byte count continue to describe captured HTML before the export
encoding marker. Attachment length must describe the actual exported bytes.
Keep downloads available independently of frame support or render admission.
Only the trusted application offers the download; authored frames gain no
download or native plugin authority. Downloaded files run outside Sedes's
rendering isolation. Both page and workspace downloads use the neutral
`X-Sedes-Download-Revision` header through the authenticated preflight/native
transfer contract; browser/client protocol changes fence separately deployed
packaged clients. Test exact revisions, captured assets, wrong-scope rejection,
and byte/metadata validation at the HTTP and native boundaries.

Committed Workpad writes publish revision invalidations on the existing
principal application stream. Browser panels subscribe and reconcile after
stream replay/replacement; they must not poll continuously or depend on a
provider turn event to notice application-owned document or draft changes.
Publication failures must retain a retry without misreporting a committed write
as failed. Event payloads stay normalized and do not carry provider identifiers
or full document bodies.

### Registered client controls

Client-facing agent actions must use the canonical `client.*` tools and normalized
active-turn authority on every backend. Capture the initiating client from the
first normalized user input at invocation admission, before asynchronous checks
or approval waits; later Steer input cannot transfer it. OpenCode's additional
provider current-input lease also fences client controls, even within an
unrestricted environment policy. Pi, Codex, Claude, and Grok use the shared
normalized turn/owner-generation checks and existing invocation cancellation.
Thread-scoped CLI/MCP source references do not prove an issuing turn before
Sedes receives the invocation. Unbound, replaced, terminal, or
unavailable source authority cannot silently become another active turn.

The server derives input attribution from a principal-scoped client registration;
browser-supplied UUIDs are never client authority. Paired management IDs and
anonymous registrations use the same control contract. Android native and WebView
share one registration. Connection generations, commands, acknowledgements and
reply-drain correlation remain client plumbing, never provider wire identities.
Do not reroute to another client, replay after reconnect, or start microphone
capture on server tool completion before the selected client's playback drains.
`client.replay_turn` is immediate, like the settings tools: it is never
deferred to turn completion, rerouted, or redelivered to a replacement
connection, and Android never stages it with the turn's deferred actions.
A poll response is capped by serialized bytes as well as count, so a few large
replay commands cannot exceed native's response limit.
Background Android recognition requires an existing ready native voice session.
Capture its voice-only disposition at acceptance: visibility changes alone cannot
turn it into deferred screen navigation or supersede the request.
This is shared client behavior for all compiled backends; it does
not change provider transports or completion authority.

Navigation and default-thread writes authorize the exact destination through
normal thread/environment policy. Settings use the client's revision and
device-owned preferences with exact profile/origin/identity thread selections.
Sedes authentication and input recovery remain connection-scoped; speech
credentials belong to the device's selected speech provider and endpoint.
Unsupported voice, including browser-only replay, no active interaction, and local
foreground/permission/setup gates must be reported truthfully. Test all compiled
backend presentations, explicit foreign targets, stale turn authority across
approval, wrong principal scope, connection replacement, and the independent
turn-completion/playback-drain ordering.

Client protocol 225 adds the device-owned `openUrl` capability. Pi SDK, Pi,
Codex, Claude, Grok, OpenCode and Antigravity expose the same thread-only
`client.open_url` through their supported agent tool presentations. This
external write always targets the source turn's starting client and accepts
no device override. Only Android supports it. Require an unlocked device and
either a focused main activity or background launch permission through
`SYSTEM_ALERT_WINDOW`. Speech and floating bar visibility are independent.
Validate HTTPS at both boundaries and acknowledge only after native dispatch.
Never replay or reroute an unconfirmed launch. Browser and Electron declare
it unsupported.

Realtime voice replies use the thread-only `voice.list_pending` and
`voice.submit_result` tools. The live exact-ID policy and runtime generation
authorize the tool call. Its target comes from the authenticated principal and
source thread, and each result requires pending requests delivered to that
thread in its connected Realtime call. Requests can be answered from later
turns, including notification turns. Keep the same authorization across native
and CLI presentations, including Grok's CLI surface.

`voice.send_update` is a separate exact-ID grant for authenticated thread
agents. It uses the same supported tool presentations and relay paths. It
targets the principal's current default-thread call even when the sending
thread differs from the call target. Keep it independent of reply tool
prerequisites, pending requests, and turn-origin client authority. Pin the
call at invocation and recheck its lifetime and inference readiness before
sending the notice and before requesting speech. Keep the sender's text in
context and have the server issue the speech instruction for the matching
notice. Treat acceptance of that instruction as the tool receipt and report
uncertainty when the outcome is unknown after dispatch.

## Model policy is backend authorization

Every backend instance owns exactly one installation-level `modelPolicy`.
Targets, execution environments, workspaces, principals, Saved Agents, threads,
queues, and automations may carry defaults or durable selections, but none may
broaden or narrow that policy. A backend policy change participates in the
backend configuration fingerprint and revision so stale prepared work is
fenced across runtime generations.

The shared modes are unrestricted `catalog`, positive `allowlist`, and
subtractive `denylist`. Allowlist and denylist entries are partial exact
matchers over native provider ID, model ID, and reasoning effort: values within
a dimension are ORed, present dimensions are ANDed, matchers are ORed, and an
omitted dimension means any value. Match native identifiers at the provider
boundary. Never compare policy to labels or to a normalized connection
namespace that merely occupies the browser's provider field. Backends without
a truthful native provider dimension reject configured provider matchers.

Use the shared reasoning effort formatter for common picker labels in Codex,
Pi SDK, native Pi, and Antigravity. Labels are display text. Retain exact
catalog values in options and apply policy to those values. Claude, Grok, and
OpenCode retain their own effort presentation.

For an interactive thread model switch, resolve the desired effort against
the destination's policy-filtered catalog with `preferredModelEffort`. Carry
an exact compatible choice across models. Resolve **Default**, an unset level
or an incompatible level to the destination's admitted default. If no default
is confirmed, require a choice among the admitted levels. Never infer a
switch default from list order, an earlier native observation or a clamped
value. A model without a configurable effort axis needs no effort.

The browser sends one opaque model option. Preserve the selected pair through
revision checks, persistence and any provider reconciliation. Codex,
Antigravity and Claude stage next-turn selections. Grok only allows draft
changes. Pi SDK and native Pi can leave a draft's required thinking selector
open and must verify the complete selection on bound changes. When a model
is confirmed but its effort is definitively refused, the backend reports
`requiresThinkingLevel` on both initial acceptance and replay. Persist the
model with no desired effort and require a new choice before input. A
pending or uncertain write cannot establish this result. OpenCode uses
reviewed variants and its native Default choice. Keep model identities for
Saved Agents and connection preferences independent of thread picker values.

Catalog projection and authoritative mutation checks must compile and consume
the same policy semantics. Filter every advertised model/effort selection, do
not fabricate configured-but-unavailable values, and do not substitute another
model or effort. An effort-specific matcher does not match a model without a
configurable effort axis. Retain a model when at least one advertised effort is
admitted (or its effortless selection is admitted), and retain an advertised
default only when that exact selection is admitted. Recheck immediately before
every new provider effect that selects, inherits, synchronizes, or invokes a
model, including create, submit, queue dispatch, retry, Steer, fork/clone,
automation, and managed terminal paths where supported. Evidence-only
reconciliation and receipt replay still report prior truth before applying
current policy to a genuinely new effect.

If a provider proves model/effort selection only at native conversation
creation, expose the normalized selectors only while the Sedes thread is
unbound. Persist the complete creation tuple, verify the provider-reported
effective tuple after create/load, and present bound settings read-only. Never
advertise a bound-thread setting action, restart, replace, or silently rebind a
conversation to imitate a post-creation mutation that the native protocol has
not proved.

Policy tightening preserves existing threads, queued input, Saved Agents,
automations, imports, settings, and history. Present a stored disallowed
selection as unavailable and block new work until it is explicitly repaired.
An empty live intersection is a settings/admission condition, not a fabricated
backend outage. Denylists intentionally admit future unmatched selections;
allowlist matchers that omit a dimension intentionally admit future values in
that dimension. Document that future-admission behavior wherever operators
choose between the modes.

Each runtime must contribute backend-owned synchronous automation admission
that validates the complete durable model/effort selection without provider
I/O. Production routes that check by the thread's scoped backend-instance ID
when enabling or updating an enabled definition, starting a manual or
scheduled run, and capturing or reserving an automation clone. Presentation
uses the same durable policy result plus any currently known catalog support
to hide attach/run controls for a known-invalid thread; reading, editing a
paused definition, disabling, and removing automation remain available. This
early rejection does not replace the authoritative backend check immediately
before provider dispatch, and it must not introduce a parallel automation
lifecycle state.

Automation schedules when a normal thread input is submitted; it does not
define a narrower execution mode. Every durable sandbox, network, approval,
tool, model, and reasoning configuration admitted for a manual turn on the
same target must remain admissible for automation. Attended approval modes use
the ordinary interaction lifecycle and may leave the thread waiting for the
principal. Do not add an automation-only "safe" tuple or silently replace the
thread's selected execution settings.

Enabled automation definitions do not own or lock their thread's configuration.
Keep supported settings editable under the ordinary backend lifecycle rules;
same-thread runs use current thread settings when preparing the operation, and
recovery preserves any frozen operation snapshot. Preserve revision checks
across settings edits and automation admission, as well as ordinary fork
inheritance. Pi SDK, native Pi, Codex, Claude, OpenCode, and Antigravity
implement this rule; Grok explicitly
does not support automation. Preserve a backend's specific setting-unavailable
reason when composing normalized capabilities.

Automation sources may have several independent definitions. Keep exactly two
run modes: `same_thread` submits to the existing source and `clone` creates one
new result per invocation. The user-facing labels are **This thread** and
**Fork**. `clone` on an unbound draft reuses normal configuration capture and
creation; on a bound source it requires native fork support and an eligible
checkpoint. Creating or uncertain source state waits. Never approximate a bound
native fork with an empty settings copy.

Target recovery resolves the run's bound result, copy receipt, or fork attempt
before consulting the source's current backing state. The copy reservation
asserts an unbound source and commits its automation receipt and run attribution
with the child row before publication. Re-entry preserves that result identity.
A deleted, reset, or aborted result cannot justify reserving another result for
the same invocation. Ordinary first-send/queue admission handles a copy child
that the user starts before the automation submits its prompt.

Automation admission resolves current thread revisions within the serialized
transactional boundary; caller snapshots must not make sibling runs conflict.
Claim-token fences apply immediately before side effects. Definitively unsent
runs may defer without keeping a worker or lease; externally ambiguous work must
follow its recorded recovery phase. Persist completed precheck results and reuse
them after deferral: shell commands cannot be assumed safe to replay.

| Backend | This thread | Fork from draft | Fork from bound source |
| --- | --- | --- | --- |
| Pi SDK | Shared normal admission | Normal settings-copy creation | Native eligible checkpoint |
| Pi | Shared normal admission | Normal settings-copy creation | Native completed checkpoint; current host instructions |
| Codex | Shared normal admission | Normal settings-copy creation | Native eligible checkpoint |
| Claude | Shared normal admission | Normal settings-copy creation | Native eligible checkpoint |
| OpenCode | Shared normal admission | Normal settings-copy creation | Unsupported; no empty-copy fallback |
| Grok | Automation unsupported | Automation unsupported | Unsupported |
| Antigravity | Shared normal admission | Normal settings-copy creation | Unsupported; no empty-copy fallback |

All paths retain backend-owned policy checks. Child threads inherit normal
configuration, never automation definitions. Automation `clone` remains the
existing semantic contract for old definitions; no fork-removal conversion is
necessary.

### Isolated workspace execution

A durable workspace sandbox is an execution-environment authority boundary,
not a provider prompt convention or a narrower filesystem helper. Assign every
allocation to the exact server-derived tenant, principal, environment,
workspace, and thread scope. Persist an opaque allocation identity and native
path, but never accept a browser-selected path or provider conversation id as
allocation authority. Revalidate the exact state-root child without following
symlinks before create, open, import, cleanup, or deletion; destructive cleanup
must never target a root, home, workspace root, unresolved variable, or glob.

An isolated clone must not share writable filesystem identity with its source.
For local Git clones this requires `--no-hardlinks`; a linked worktree is not an
independent clone. Construct clone and worker launches as executable argument
vectors rather than shell strings, bound cancellation and output, avoid host-
authority checkout hooks and filters, and clean a partial clone only after
exact-target revalidation.

A read-only source sandbox must keep its writable allocation home distinct from
the source. Mount the exact server-authorized source read-only at the semantic
workspace path inside that home, revalidate both canonical paths and reject
overlap before every launch. A shared home-rooted executor may retain shell and
structured mutation access to private-home and temporary paths; the read-only
workspace mount itself must remain the write-denial authority for every tool.
Its lifecycle must never present clone-only Git handoff or delete the source
when retiring the private allocation.

Treat model output, repository content, and every model-invokable executable as
untrusted. Use a closed tool allowlist and route every admitted workspace tool
through the same sandbox executor. Provider discovery, project extensions,
arbitrary custom tools, management CLIs, and future SDK tools grant no
workspace authority by default. Canonical Sedes application agent tools may
remain host-owned only when they execute through the existing scoped facade and
authentication, and the thread's exact enabled-tool policy and native
presentation mode remain authoritative. They must never substitute a host
filesystem or shell implementation for a workspace builtin. Assert the
complete workspace builtin catalog after initial resource loading and reload.
If a workspace tool cannot use the sandbox execution channel, declare it
unsupported; never invoke a host implementation as fallback.

When an embedded provider SDK supplies a built-in tool catalog, pin an explicit
backend-private disposition for every built-in in the integrated release.
Classify built-ins by authenticated or SDK-owned source identity, not by name
alone. Exclude each known unsupported tool at SDK construction without using a
closed provider allowlist that would conceal project extensions or future
catalog drift. Independently audit the resulting registry at construction and
after reload: unknown future built-ins, malformed identities, untrusted
overrides, and residual host implementations in executor-backed topologies
must fail closed before acquiring tool authority.

Build the sandbox mount and environment tables as allowlists. Expose one
private writable home, mount either its writable checkout or the exact
read-only source at a stable child path, expose minimum read-only runtime
dependencies, a new PID-scoped `/proc`,
minimal `/dev`, and ephemeral temporary storage. Outside an explicitly selected
read-only source mount, do not expose the source checkout, host home, broad host root, unrelated state,
ambient credential files, agent/container/display sockets, or session/system
buses. Clear the environment and reintroduce only reviewed semantic values.
Credentials, socket selectors, environment injection hooks, and opaque
capabilities do not belong in inherited environment variables or command
arguments.

When the sandbox asks Bubblewrap to disable nested user namespaces, it must
also assert that the restriction took effect. A best-effort request without the
corresponding enforcement check is not a proved boundary.

Network profiles are explicit authority. An isolated profile creates a network
namespace; an execution-host profile deliberately includes the host's network
and loopback services and must be presented as such. Missing sandbox support,
failed namespace probes, launch or handshake failure, malformed protocol,
worker loss, and unknown operations all fail closed without an unsandboxed or
best-effort namespace fallback.

Treat the installation's configured profile list as a strict authority ceiling.
Default that ceiling to isolated networking only; execution-host networking
requires an explicit operator opt-in and cannot be inferred from target kind,
browser selection, or a previously persisted allocation. Advertise only the
intersection of current policy and a functional runtime preflight, validate it
again before allocation reservation, and revalidate it when acquiring an
existing allocation so policy removal fails closed.

Own each worker generation and its complete process group. Cancellation and
shutdown stop admission, reject pending calls, fence stale responses, and use a
bounded graceful stop followed by forced descendant cleanup. Never replay a
mutating operation whose outcome is unknown. Stopping a worker and deleting a
persistent allocation are separate lifecycle actions: keep is the safe default,
while deletion requires exact-scope authorization, dirty/untracked/unpublished
work evidence, explicit confirmation, and durable retry semantics.

Audit every compiled backend and topology explicitly. A first local-provider
implementation does not imply SSH, sidecar, automation, terminal, Saved Agent,
fork, or other-backend support. Advertise support only when allocation,
tool-routing, sandbox, persistence, cancellation, recovery, retention, and
deletion semantics are all implemented at the selected execution environment.
Use a real sandbox integration test on every supported platform to prove host
sentinels and source paths are unavailable, the private checkout is writable,
network profiles differ as promised, and descendants die on cancellation;
argument-only mocks are not sufficient security evidence.

For each compiled backend, record whether native provider, model, and effort
identities are implemented or unsupported, then audit catalog filtering,
defaults/preferences, settings mutation, create/submit/queue/Steer/retry,
fork/clone, Saved Agents, automation dispatch, managed terminals, recovery,
and no-live-intersection behavior. Unsupported paths must remain typed and
fail closed.

## Configuration and persistence

Supplemental Files roots are principal- and workspace-scoped application
state, independent of backend conversation cwd. File-capable local and SSH
environments must admit authorized roots above or below Primary, including
nested repositories with their own Compare view. Exact Primary duplicates and
overlap between supplemental roots remain rejected. Resolve overlapping file
links through the most-specific authorized root and serialize edits by
canonical destination. Apply these rules consistently at attachment,
persistence, and availability revalidation; environments without Files support
must continue to reject attachment.

Configuration schemas are strict and versioned. The database is authoritative
for principal-owned desired configuration, while bootstrap files contain only
installation settings. File import is an explicit atomic one-time operation
that preserves IDs and reconciles principal ownership; normal startup never
reimports an old file. Reject unknown keys, malformed releases, unavailable
compiled modules, unsafe endpoints, and unsupported topology combinations
before applying a revision. Keep Settings available when no runtime is usable.
Import must include all retained scoped backend, environment, and target
definitions before adopting legacy ownership, including disabled definitions.
Projection requires the matching immutable identity reservation. Runtime
snapshots expose only current definitions; retained observations remain usable
for receipt recovery. Settled configuration receipts may expire only behind
the monotonically advanced expected revision; pending and unknown lifecycle
receipts must retain their recovery evidence.
Runtime construction and detached administration must select connection profiles
by the target IDs in the current principal-owned configuration. Removed profiles
remain stored for historical thread bindings but are not runtime inputs. Keep
explicitly configured disabled targets in those inputs; filtering on `enabled`
alone does not preserve the configuration contract. Verify connection removal
followed by backend Start and main restart for all compiled backends.
Do not add aliases,
dual-shape parsers, or implicit migration paths unless a compatibility period
is explicitly requested.

Resolved provider credentials and secret-reference contents are never sent to
the browser, logged, placed in error details, or persisted in ordinary application
rows. User-supplied literal environment bindings are configuration values and
remain readable through the authorized Settings and environment/backend detail
APIs, even when a user stores a credential as a literal. Do not mask those
literals by name. Persist fingerprints or bounded metadata only when recovery
needs to prove which referenced credential authority was used.
Secret-reference choices must be available at the actual execution boundary.
The persistent sidecar's sanitized bootstrap environment is not a credential
transport. Remote OpenCode therefore requires a host-local protected password
file, while local OpenCode also supports its approved environment references.
Reject an unavailable reference at configuration admission; never broaden a
bootstrap probe to return host secrets through main.

Execution-settings inventories and detail navigation share one principal-owned
configuration snapshot. Preserve lifecycle receipts independently of visible
rows and selected sections; filtering must not cancel or replay commands. A
receipt-triggered refresh updates runtime observations without silently rebasing
an open configuration draft onto a newer revision. A temporarily busy refresh
must continue checking the original receipt until both outcome and configuration
revision are confirmed. This client presentation rule applies to Pi, Codex,
Claude, and Grok without widening any backend's runtime capabilities.

Desired revision, observed runtime state, applied revision, controller epoch,
and service incarnation are distinct. Persist intentional disconnect/stop
before its side effect, and honor it during reconnect and automatic upgrade.
A persistent sidecar owns its resources across upstream attachment loss;
provider-native stores still own canonical history. Before replacing an
execution environment, check every bound main-side actor before withdrawing
any sibling backend. Active work leaves the change pending. Backend effective
revisions cannot advance while their environment configuration remains pending;
new driver admission rejects a stale backend configuration with a retryable
runtime-unavailable result. Offer backend Disconnect only when the provider
runtime persists independently of its main-side attachment. This excludes Pi
SDK (including remote workspace operations), local native Pi, Codex, Claude,
Grok, and Antigravity, and owned local OpenCode;
persistent remote native Pi, Codex, Claude, OpenCode, and Antigravity retain
their disconnect controls. OpenCode also permits detaching a local external
daemon without stopping it. Unchanged
reconciliation must not republish application snapshots, replace advisory subscriptions, or
invalidate target health.

Idle eviction is a thread-owned release decision, distinct from main shutdown,
operator Stop, and carrier loss. Use the existing conversation retention policy
(default one hour); do not introduce a shorter process timer. Retained handles,
creation-to-attachment handoffs, and complete backend operations keep a shared
runtime resident. Last eviction releases it after operations drain. New use
waits for proven cleanup and a fresh generation, without replaying a request or
changing the configured backend's enabled/automatic-start preference. Idle
residency is available-on-demand, not an outage. Cleanup failure fences future
launches; it must not replace an authoritative operation result.

An empty Codex creation can be memory-only and remains retained while its
application creation/recovery handoff is pending, until attachment or an
explicit runtime Stop/restart. Do not expire that protection on a shorter timer.
A successful native fork already copies durable history and may never be
opened: release its temporary remote subscription when the main-owned fork
operation finishes instead of retaining a creation-to-attachment lease.

Codex holds one shared stdio process or external connection per principal/backend
instance. Idle teardown stops only owned stdio; external UDS/TCP servers remain
running. Claude evicts each query/CLI child separately and releases the shared
worker/supervisor after its last query and semantic operation. Pi SDK and Grok
keep their existing per-conversation cleanup. Native Pi and Antigravity retain
execution-host owners with per-session processes and evidence-driven cleanup.
OpenCode releases an external attachment independently of its daemon. Stock
native background inventory cannot prove retirement of an owned daemon safe. Persistent hosts
require explicit authority from the current scoped controller: main/carrier
detach alone never authorizes retirement
of retained queries, active work, pending interactions, or unacknowledged results.
The remote runtime protocol must distinguish idle from failed or stopped and
must fence older incompatible carriers when adding these release operations.
Required provider-private response changes also advance the sidecar wire
version: matching build metadata alone does not protect attachment to an older
service retaining work. Deliberate shutdown may retain final receipts for
reattachment and acknowledgment; observing a closed native process during that
handoff must not manufacture an unexpected-failure receipt.

Automatic upgrades require
fenced, authoritative idle and cleanup evidence for every owned resource,
including terminal checkpoints and unsettled mutation outcomes. Unknown state
blocks automatic replacement. Before declining a compatible upgrade on cached
provider activity, use a bounded existing-owner refresh. A provider that
retains application receipts can use the admitted module to reconcile them
with scoped durable evidence. Read management status again after that pass,
and fence and recheck resources on the service before retirement. Antigravity
uses its native activity inspection and exact operation acknowledgments.
External OpenCode accounts for work the sidecar can interrupt, including
independently callable tool routes and undelivered results. Its independent
daemon can survive a sidecar upgrade. Owned OpenCode and the other persistent
providers keep their existing retirement requirements. Persistent terminal termination waits for the
host's exit evidence; failed signal delivery cannot manufacture an exit or a
cleanup receipt. A reachable host's exact-incarnation-unknown rejection records
lost continuity with no exit code or cleanup claim. Keep control admission
rejections distinct from uncertain effects and carrier failure. Repeated final
history recovery must preserve matching journal/database heads and acknowledge
only after the checkpoint and final status are durable. A stable management protocol must remain usable
when the runtime protocol is incompatible. Explicit confirmed Stop is independent
of provider history handoff: fence admission, interrupt owned execution or detach
an external provider, retain bounded disposition evidence where possible, and
report incomplete outcomes as unknown. Evidence retention failures must not veto
intentional Stop; actual owned-process cleanup failures still block replacement.
Native Pi, Codex, Claude, OpenCode, and Antigravity persistent hosts implement
this policy. Pi SDK keeps its model loop on main and uses the shared actor
shutdown plus remote workspace cleanup; Grok
uses shared local actor shutdown and has no persistent provider host. Disconnect
continues to preserve independently hosted work. Controller replacement must
fence stale writers.

Database changes use one-way migrations and preserve scope in keys and foreign
relationships. A newer schema fails closed. A migration does not change the
provider's ownership of native history.

Treat applied migration SQL, persisted opaque-ID derivation domains, and
credential/key-derivation domains as versioned storage formats rather than
product copy. Never edit checksummed historical migration SQL or mechanically
rename a domain whose output is already persisted or held by an external
client. Leave such a domain byte-stable, document why its historical product
name remains, and make an end-state schema change through a new forward
migration.

Provider-owned history is not application state available for an in-place
rename. When an explicitly approved migration requires compatibility with
authenticated historical carriers, markers, or correlation IDs, accept only
the exact inventoried legacy formats under their original authentication
domains and continue emitting only the current format. Legacy recognition must
remain fail-closed, backend-private, and covered through the consuming history,
reconciliation, recovery, and presentation paths rather than only by an
isolated parser test. The legacy workspace scope of delivered Task snapshots
is the one inventoried exception shared across backends: the Codex, Claude,
and Pi carriers recognize it through one server-only stored schema, described
in [Interactions, input, and interruption](#interactions-input-and-interruption),
and it never reaches a browser or normalized backend contract.

### Project and location removal

Removal is principal-owned lifecycle state (`removed_at` on a workspace or a
project), independent of thread Active/Snoozed/Parked/Archived state and
environment filesystem grants. All compiled backends share its
application admission and retirement boundaries; no provider-specific delete
operation is invoked. Preserve native bindings/history and all
workspace-related application records. Every commit keeps the membership
invariant: an active location never belongs to a removed project.

Location removal fences terminal admission, thread runtimes, and Files
operations; rechecks the location revision, exact thread membership, durable
pending work, live terminals, and enabled schedules at commit, reporting the
first blocker; advances the project's membership revision; then publishes an
authoritative application replacement. Removing a project's last active
location leaves the project active, with its project-scoped Tasks and
Workpads.

Project removal checks the project's revision and membership revision, then
reports every blocker across every active location before fencing anything:
durable pending work, enabled schedules, live terminals, and loaded runtimes
that idle retirement would refuse (`busy_runtime`), each with its location,
environment, and thread IDs. The HTTP refusal is an `invalid_transition` error
with a `blockers` array beside the shared error envelope. Without blockers,
each active location is fenced in workspace-ID order (terminal admission,
thread runtimes, then Files) and every fence is held; the fences fail fast,
so nesting them cannot deadlock. One transaction then rechecks both
revisions, the exact location and thread set, and the durable blockers,
removes the locations and the project, and marks those locations
`removed_with_project`, clearing marks an earlier removal left on locations
that are still removed.

Queue/creation/fork/automation admission must also check workspace state at
reservation, so earlier validation cannot admit work after removal; the
membership invariant keeps that check sufficient after a project removal.
List projections omit removed locations, removed projects, and their threads,
together with the Tasks and Workpads scoped to them, while retained read
identities remain valid.

Only an explicit validated open or restore can revive a removed location, at
its original workspace ID, environment, and canonical path: a user's, or an
agent's `workspace.open` that names the location's own active project.
Restoring or adding a location changes which environments reach the project,
so an agent or Tool client needs that project's authority, computed against
its membership before the change and rechecked at commit. An agent's open
without a project never revives a location; it fails and names the project.
Background revalidation and in-flight discovery must not restore it. A
location restore is refused while its project is removed, fails when the
directory now resolves to a different canonical path, and fails when the
location moved to another project while validation was pending; the restoring
transaction rechecks that project.
Project restore clears only the project's removal, then restores each
requested location individually through that revalidating path and reports
each outcome, so one failed location leaves the project and the others
restored. Settings preselects the locations marked `removed_with_project` on
available environments. Restore never enables paused schedules.

Moving a location and merging a project are not removals: they retire nothing
and leave idle runtimes loaded. Each rechecks its revisions and the exact
thread set and refuses durable pending work. The commit runs in the same
synchronous turn as a final observation of every affected thread runtime,
after in-progress runtime maintenance settles, and refuses a busy or
still-establishing runtime; `disconnected` does not block. A move leaves the
project's own Tasks and Workpads in the project. Merge moves every source
location, removed ones included, and every project-scoped Task and Workpad,
advancing each Task's revision and writing a Workpad revision for its new
scope, then deletes the empty source project.
Both publish an application replacement and each affected thread's
application state, including the open streams of dormant bound threads,
without attaching a provider.

## Required cross-backend audit

For every backend-facing change, record an implemented or intentionally
unsupported disposition for every compiled backend. Audit at least the
surfaces that apply:

| Surface                            | Questions to answer                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration and startup          | Is the shape strict? Does preparation fail before mutable startup? Who owns resources?                                                                                                                                                                                                                                                                               |
| Protocol binding and artifacts     | Does the selected official artifact match the exact surface and topology? Are provenance, runtime validation, extension ownership, bounds, facade authority, drift checks, and single-parser cutover explicit?                                                                                                                                                       |
| Capability projection              | Is support truthful at exact scope and generation? Does direct invocation fail closed?                                                                                                                                                                                                                                                                               |
| Discovery/import/create            | Are namespace, paging, binding, titles, partial success, and recovery covered?                                                                                                                                                                                                                                                                                       |
| History and streaming              | Are snapshot bounds, ordering, correlation, reconnect, duplicates, and stale events covered?                                                                                                                                                                                                                                                                         |
| Input lifecycle                    | Are send, steer, queue, stop, attachments, Task references, immutable acceptance snapshots, and active-turn races explicit? Does Stop return every accepted, unstarted Steer as not sent on exact per-input evidence, per the Stop rule? Can several Steers await materialization at once, each resolved on its own evidence, with serial provider calls and Submit never passing them?                                                                                                                                  |
| Completion consumers               | Does each obligation bind one exact operation, register atomically, consume one immutable normalized terminal snapshot, materialize idempotently, recover after restart, retain authenticated provenance, and give each compiled backend an explicit Steer, Queue, or unsupported disposition without provider-native leakage?                                 |
| Provider output artifacts          | Are exact native completion and byte authority, image origin, immutable scoped storage, duplicate live/history observation, normalized metadata, content retrieval, bounds, unavailable projection, topology, path-capture authority and host attribution, in-band viewed-image publication, path-free view errors, and input/tool-result separation explicit?       |
| Settings and provider features     | Are policy, desired/effective evidence, generation, turn-boundary application, persistence, native mapping, revisions, receipts, Saved Agents, and unsupported paths covered?                                                                                                                                                                                        |
| Model policy                       | Is it backend-owned and fingerprinted? Are native provider/model/effort matcher dispositions, catalog intersection, defaults, every new provider-effect boundary, stale stored selections, empty intersections, denylist future admission, and receipt/reconciliation ordering covered?                                                                              |
| Interactions                       | Are kinds, answers, interruption, force-reset cancellation, reconnect, and sensitive data covered?                                                                                                                                                                                                                                                                   |
| Forks                              | Are ancestry, exact selected turns, latest-provider-snapshot capability, lineage boundary/source-turn nullability, acceptance races, active-leaf interruption, immutable context, provider-history fidelity, backend fallback, and unresolved outcomes covered?                                                                                                      |
| Environments and Files             | Are local/remote authority, exact sidecar providers, no-fallback behavior, paths, idempotency, and cleanup covered?                                                                                                                                                                                                                                                  |
| Application terminal resources     | Are all environment providers explicitly implemented or unsupported? Are process/panel/End separation, initial-CWD authority, bounded checkpoint and `CSI 3 J` floor semantics, output ordering, preemptive epoch-fenced control, input reconciliation, zero-viewer lifetime, retained interruption truth, Sidecar revision, and no-local-fallback behavior covered? |
| Agent tools, skills, and terminals | Are presentations/transports, native scoped environment/config injection, Saved Agent bootstrap, catalog filtering, eligibility, executable/endpoint authority, secrets, PTY, admission, and lifecycle covered?                                                                                                                                                      |
| Persistence and tenancy            | Are all keys and caches scoped? Are migrations and wrong-scope denials tested?                                                                                                                                                                                                                                                                                       |
| Browser-derived bulk collections   | Is exact visible membership explicit and bounded? Does the server rederive scope, revisions, eligibility, Tasks, stashes, and blockers; reject selector expansion; commit all-or-nothing; retain external workspaces; and give every backend an explicit shared-application or unsupported disposition?                                                              |
| Shutdown and recovery              | Can admitted work outlive disposed dependencies? Are unresolved mutations reconciled safely?                                                                                                                                                                                                                                                                         |
| Browser and documentation          | Is the UI capability-driven? Do navigation, setup guidance, and shared feature tables cover every compiled backend, including explicit unsupported dispositions and the Pi SDK/native Pi distinction? Are user/operator claims current and provider-neutral?                                                                                                                                                                                                                                                                                  |

“No code path exists” is not enough for required contributions: provide a typed
unsupported implementation or a capability test that proves the request is
rejected at the authoritative boundary.

### Packaged client boundary

Bundled Android and Electron clients are deployment shells around the same
normalized React application, not backend integrations. They load committed
web assets locally, save presentation-owned server profiles separately from
native encrypted credentials, and must
not embed provider SDKs, native identifiers, backend configuration, or a
server. A new packaged platform requires its own code-owned application origin,
explicit installation opt-in, exact CORS/Host/Fetch Metadata/CSRF treatment,
and real API, SSE, and WebSocket runtime evidence. A browser-selected server
URL never selects tenant, principal, backend, target, or execution environment
authority.

Speech formatting is device-owned presentation over normalized notification text.
Prepare complete notification parts independently before assembly and transport
chunking, preserve original envelopes so queued speech can be rebuilt when settings
change, and leave shared transcripts and backend event/history text unchanged.
This boundary applies equally to all compiled backends.

Client response compression belongs after normalization and applies equally to
all seven backends. Select eligible JSON read routes explicitly; mutations, credentials, upload
contracts, and exact-byte downloads retain their own transport rules. Thread
and application SSE use one shared response writer for events, diagnostics,
errors, drains, and shutdown. Preserve decoded frame and pending-byte limits,
prompt event flushing, and immediate disconnect/revocation cleanup. Browser,
Android WebView, Electron, and native Android voice HTTP use their normal gzip
decoders; do not introduce a backend-specific browser codec or compression
state shared across responses or principals.

### Paired-client admission

Production HTTP management routes, content routes, event streams, and
WebSocket upgrades require shared paired-client admission by default before provider or
workspace operations. Browser cookies and native per-profile credentials map
to server-derived scope; never derive a tenant or principal from a client
profile, origin, pairing label, or connector-supplied ID. Sidecar credentials
are independently bound to connector identity and restricted to outbound
routes. Registration approval, environment grants, and runtime tickets do not
substitute for authentication. Preserve revocation across active carriers and
fail closed on absent, expired, wrong-kind, or wrong-connector credentials.

All compiled backends use this shared ingress boundary; their provider
protocols, native login credentials, capabilities, history, and runtime semantics
are unchanged. Agent-tool source references and Tool-client credentials retain
their dedicated admission and do not authenticate unrelated management APIs.
The installation-owned `SEDES_AUTH_REQUIRED=false` startup override bypasses
paired-client checks only; retain Host/Origin, CORS, CSRF, host approvals,
execution grants, and dedicated Tool/source-reference admission. Retain stored
credentials across toggles and revalidate expiry and revocation when required
authentication resumes. Do not add automatic first-client claim authority.
Manual enrollment uses the shared short-code parser and installation-wide durable
guessing and request limits; endpoint-specific or provider-specific pairing must
not bypass them. Enrollment codes and persistent client credentials are distinct
contracts. Private managed Local grants retain their high-entropy IPC authority.
Public frontend and connector assets contain no authority. Add each new API or
upgrade route to the authentication audit and test unauthorized admission as
well as the normal scoped operation.

## Verification expectations

Use focused unit and integration tests plus the reusable backend-driver
conformance fixture where applicable. Cover success, malformed native input,
unsupported capability, wrong scope, stale revision/generation, timeout,
disconnect, shutdown, and recovery.

Then run the deterministic repository sequence in
[Development](../developer/development.md). Authenticated Pi, Codex, Claude,
Grok, OpenCode (`test:live-opencode`), and Antigravity
(`test:live-antigravity`) suites consume provider capacity and require explicit
user authorization; never cite them as evidence unless they
were actually run for the final change. OpenCode's separate
`test:real-opencode` suite uses isolated stock binaries and loopback fixtures
only and does not establish live-provider qualification.

## Review checklist

Before calling a backend-facing change complete:

- the contract layer and every ownership scope are written down;
- native shapes and secrets remain private;
- shared transport and protocol layers contain no backend semantic defaults or
  protocol-mode switches;
- official or generated artifacts have pinned provenance, runtime validation,
  and exactly one production parser;
- executable admission is separate from artifact provenance, permits documented
  compatible upgrades by default, and records evidence for any exact-version
  exception;
- operator-installed provider executables are never digest-pinned, while
  Sedes-owned workers and sidecars retain exact artifact verification;
- native per-session/per-turn environment or capability injection is explicitly
  implemented with scoped authority or intentionally unsupported without an
  ambient process-environment fallback;
- every compiled backend has an explicit disposition;
- capability projection and mutation enforcement share one authority;
- failure, ambiguity, recovery, reconnect, and shutdown are specified;
- configuration and persistence are strict and scope-safe;
- normalized browser wire-shape changes advance the client protocol version;
- every normalized activity kind has an explicit full/summary browser
  projection and grouping disposition;
- unsupported and wrong-scope paths fail closed;
- focused tests cover each backend and the shared contract;
- current user, operator, architecture, and backend docs agree; and
- historical plans or milestone records are not presented as current truth.

## Related documentation

- [Architecture](architecture.md) — shared authority, lifecycle, persistence,
  and security map
- [Backend internals](backends/index.md) — current provider-specific design
  documents
- [Operator backend guides](../operator/backends/index.md) — configuration,
  prerequisites, and operational behavior
- [Developer overview](../developer/overview.md) — repository map and test
  selection
