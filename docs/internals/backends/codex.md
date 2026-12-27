# Codex backend internals

This document defines the contributor-facing Codex integration contract:
protocol selection, runtime ownership, native thread binding, history and event
projection, durable recovery, and backend-specific features. Provider JSON-RPC
methods, notifications, requests, native identifiers, rollout history,
transport frames, and process topology stay private to
`src/server/backends/codex`.

For installation, topology selection, configuration, and operational
troubleshooting, see the [Codex operator guide](../../operator/backends/codex.md).

## On this page

- [Protocol and release admission](#protocol-and-release-admission)
- [Runtime and transport generations](#runtime-and-transport-generations)
- [Account quota observations](#account-quota-observations)
- [Native thread creation and binding](#native-thread-creation-and-binding)
- [History and event projection](#history-and-event-projection)
- [Asynchronous question items](#asynchronous-question-items)
- [Delivery and interaction routing](#delivery-and-interaction-routing)
- [Generated image artifacts](#generated-image-artifacts)
- [Viewed-image capture](#viewed-image-capture)
- [Execution settings and feature persistence](#execution-settings-and-feature-persistence)
- [Forks and recovery](#forks-and-recovery)
- [Agent-tool integration](#agent-tool-integration)
- [Managed TUI integration](#managed-tui-integration)
- [Contributor verification](#contributor-verification)

## Account quota observations

`CodexAccountUsageSource` owns one in-memory snapshot and one 30-second timer
per principal/backend/environment runtime. The first `ready` or `idle` lifecycle
observation starts polling; later transitions do not fetch immediately. At most
one `account/rateLimits/read` request is in flight. Explicit `quota.get`
refreshes and scheduled reads share that request and cache. Cancelling one
caller leaves the request running for any remaining callers or scheduled poll.
During startup or reconnection the read can join one pending connection
attempt without advancing the supervisor's retry timer. The shared facade's
short residency lease wakes a parked runtime for the read and releases it
afterward. Operator Stop closes quota sources before actor cleanup and remote
shutdown begin. Module close and pre-cleanup Stop also close the source
idempotently, cancel its request, and prevent late publication.

The request sets `excludeResetCreditDetails: true` and does not advertise Luna
Reserve support. The method is explicitly classified as a read on the sidecar,
so it creates no mutation receipt. Current generated bindings admit it; older
sidecars reject it without inventing a fallback. Full successful responses replace
the observation; errors publish absence. Polling continues after auth errors to
discover a later login. Native account updates also occur on ordinary connection
initialization. The generated profile accepts `hc_consumption`, `law`, and
`finserv` in account notifications and quota responses. The quota display labels
these plans Enterprise.

Only `rateLimitsByLimitId.codex` contributes. The backend converts used percentages
to bounded remaining percentages, durations to minutes, and reset times from
Unix seconds to milliseconds. Optional plan and opaque account ID come from the
same response. Credits and unrelated model buckets are excluded. A reading can
describe the previous account briefly after an account switch; it is an observation,
never account authentication or permission to send.

The normalized `accountUsages` application collection carries these observations
through the principal-scoped stream and its replay/checkpoint projection. Targets
include their application backend instance ID so the composer can select the
exact backend and environment. There is no browser polling or connection-interest
tracking. Client expiry hides readings after ten minutes or a reported reset.
Claude also contributes [subscription quota](claude.md#account-quota). Antigravity reads [CLI profile quota](../../operator/backends/antigravity.md#account-quota). Pi SDK, Pi, Grok, and OpenCode contribute the unsupported source.

## Protocol and release admission

Sedes pins `@openai/codex` 0.180.0 as its development-time generated protocol
baseline. Generated TypeScript, JSON Schema, the method
inventory, hashes, and release evidence live under
`protocol/codex-app-server/0.180.0`.

Owned Codex processes support Linux x64 and macOS arm64/x64. External
topologies retain their separate transport and execution-environment
requirements.

The compiled Codex backend supplies exactly one `0.180.0` generated parser
profile and persists that value for diagnostics and runtime-generation
integrity. It is not operator configuration and remains separate from
executable admission. Owned and external runtimes admit stable releases at or
above 0.177.1. Build metadata is allowed. Prereleases, malformed versions,
versions below the floor, and explicitly excluded known-bad releases are
rejected.

Releases newer than the 0.180.0 tested-through threshold receive a
provider-private `newerThanTested` assessment for the installation advisory.
They still use only the pinned 0.180.0 stable and experimental validators and
gain no capabilities from their version. Managed TUI uses the same
operator-installed command policy in every deployment: an optional canonical
`tuiExecutablePath` override, otherwise the first `codex` on `PATH`, with the
same release admission repeated at every Start. Missing or incompatible
commands disable only managed TUI.

Managed TUI disables the native startup update check for that process. An
update prompt must not intercept terminal input or replace the executable
outside Sedes release admission; operators update the installed command
separately.

The official validators own item lifecycle metadata and MCP app UI
metadata. Sedes maps available item `startedAtMs`/`completedAtMs` into the existing
normalized `startedAt`/`completedAt` fields for live events and loaded history.
Item-local non-null values take precedence per field over event or page-entry
values; both sources are validated before projection. Existing timing
presentation consumes these same normalized fields.
Missing timestamps stay absent, and command/MCP `durationMs` remains independent.
If wall-clock times run backwards, Sedes retains the observed start and omits
the inconsistent completion; it does not infer a duration.
Timestamps are not usage evidence. MCP app UI stays provider-private.
File-backed images are recognized without treating file IDs as URLs or paths;
unavailable bytes remain visibly unavailable. Sedes validates generated-image
IDs, source path text, and input digests as provider-private metadata. Generated
output needs in-band bytes to appear as a transcript image. Interrupted turns retain meaningful
native errors as bounded warning notices; an ordinary Stop adds no error notice.

The generated profile accepts URL-or-file-reference audio in native user content
and function-call output. File identifiers remain bounded provider-private
metadata; no audio playback, attachment submission, or file retrieval is implied.
Sedes does not advertise `requiredHumanApproval`; unexpected `humanCommand`
approvals fail closed.

Sedes validates version 1 assistant moderation display metadata, item-completion
token counts, native executor environments, and the nullable MCP registration
scope as bounded provider-private data. MCP tool items and standard form and
URL elicitations keep their existing normalized projection and authority.
Additional executor selection stays outside the Codex capability contract.

The shared live and history item refinement also validates assistant moderation
and generated-image metadata. Assistant moderation may include nullable
`promptWellbeingResults` with input item IDs, labels, and numeric scores.
Generated images may include an
`imageMetadata` JSON object subject to the binding's bounded JSON snapshot.
The [binding limits](../../operator/backends/codex.md#version-compatibility)
apply even when Codex permits larger metadata. Both values stay
provider-private.
[Moderation metadata](https://github.com/openai/codex/pull/63886) ·
[Generated-image metadata](https://github.com/openai/codex/pull/62871)

Turn replies, events, and saved history carry a nullable `clientTurnId`.
The provider turn ID continues to identify the turn for delivery, recovery,
and transcript projection. Sedes bounds the nullable `itemsRevision` on
`thread/resume` and `thread/turns/list` responses and discards it. The
revision belongs to the response, outside the initial resume page.

Sedes requests only `itemsView: "notLoaded"` from `thread/turns/list` and
requires an empty item array on every returned turn. Experimental turn
`metadata` can still accompany these headers. Sedes validates and discards
the bounded records, including command, reasoning, commentary, file edit,
agent, tool card, MCP and generated-image summaries. Provider-supplied
identifiers such as resource URLs use the metadata string limits. Native
Codex identifiers retain their stricter bounds. Only the underlying turns
and items supply transcript and delivery evidence.
[Caller turn IDs](https://github.com/openai/codex/pull/66236) ·
[Turn metadata](https://github.com/openai/codex/pull/66420) ·
[Item revisions](https://github.com/openai/codex/pull/66798)

Provider-specific `model/list.modelProvider` selection resolves the model catalog
for the thread's saved native provider. Thread catalog validation keeps that
identity within the Codex backend. The browser's provider identifier names the
Sedes connection. Operators install app-servers and managed TUI commands
separately from Sedes.

The [runtime qualification](../../../protocol/codex-app-server/0.180.0/runtime-compatibility/README.md)
records release artifacts, isolated runtime checks, and verification limits
for 0.177.1, 0.179.0 and 0.180.0. The same parser handles the absent
`itemsRevision` on 0.177.1 and validates the value when sent on newer releases.
The [offline MCP history probe](../../../protocol/codex-app-server/0.180.0/runtime-compatibility/0.180.0-mcp-history-linux-x64.json)
also verified that the 0.180.0 runtime and parser could read legacy and
paginated MCP histories created with Codex 0.177.1 and 0.179.0.

Codex 0.180.0 sends `agentMessage.fileEnvironment` even when the value is null.
Older replies can omit it. The live and history decoders validate the native
environment ID, optional working directory and workspace roots as private
metadata. These paths never grant file access or change link resolution.
Standalone `functionCallOutput` items can carry a nullable `kind` and optional
`isSteer` flag. They stay private and supply no Sedes delivery evidence.

Sedes opts into the contracted experimental `thread/settings/update` and
`turn/settings/update` methods. Unknown experimental methods are rejected.
The stable, invoked
`thread/turns/list` and `thread/items/list` methods provide paginated history.
Conversation Stop may use `thread/turns/list` with `itemsView: "notLoaded"`
regardless of the history adapter, solely to choose the current native target
without reading item history. It selects that target once and never retries
against a replacement turn.
Live control observations take precedence over hydration snapshots and older
submission receipts. An exact native no-active-turn reply confirms a no-op;
an exact target-mismatch rejection proves non-application. Other unclassified
error replies after dispatch remain unconfirmed, and are never retried as a
new Stop operation.

Method stability is distinct from the selected wire artifact. Because Sedes
initializes app-server with `experimentalApi`, the adoption manifest selects
the exact experimental definition for reviewed thread requests, settings update,
command approval, MCP elicitation, settings-updated, thread-started,
read-state-changed, and `thread/turns/list`. `thread/items/list` and remaining
adopted directions use the stable artifact. No direction falls back between profiles.
RPC admission recognizes the official stable server notifications, including
`thread/readState/changed`, decoded with its selected experimental artifact. The generated
inventory records each reviewed thread-routing path for bounded resnapshot
recovery. Adopted notification directions have explicit dispositions. The exact
`turn/moderationMetadata`, `model/verification`, `model/safetyBuffering/updated`,
`thread/prediction/updated`, `item/commandExecution/terminalInteraction` and
native `thread/section/changed` advisories are validated, including bounded
routing identities, then ignored before transcript queuing or mutation
accounting. An empty command poll or terminal write carries no output or
completion evidence. Sedes discards its stdin. This live notification still
closes the RPC replay window for unfinished item starts. Native section
changes do not alter Sedes-owned groups. These notifications do not change
transcript or completion authority. Malformed scoped notifications still
invalidate the projection, and history changes,
model reroutes, generation changes and genuine sequence gaps retain recovery.
Other notifications retain their reviewed consumers or conservative recovery
when an active conversation has no semantic disposition. Official notifications
without an active consumer are bounded and discarded without retaining their
payloads.

Codex 0.163.0 introduced native receipt metadata to `thread/list` and `thread/read`
and the stable `thread/readState/changed` notification, which can precede
`turn/completed`. These values are structurally validated and bounded, then
discarded before transcript queuing or mutation accounting. Nullable or omitted
receipt fields follow the one official schema, with the exact selected schema. Receipt state is never completion or delivery evidence and
does not replace principal-owned Sedes completion attention. Native read-state
mutations remain unsupported. This compatibility change is private to Codex;
Pi, Claude, Grok, and OpenCode retain their existing contracts and capabilities.

The 0.153.0 command-approval request distinguishes ordinary commands from
`writeStdin`. Sedes handles both kinds. A `writeStdin` approval requires a
distinct approval ID, its visible command context, and exactly ordered
`accept`/`cancel` decisions; policy and network amendments fail closed. It is
correlated to the current turn and original terminal item before the existing
normalized decision interaction is published. The `openaiForm`, `openai/form`, and `openai/userVerification` MCP
elicitation variants are structurally recognized but rejected by the semantic
gate because Sedes does not advertise or implement that extension. This
release cutover remains provider-private: it does not change shared backend
contracts, capabilities, or the Pi, Claude, Grok, and OpenCode dispositions.

MCP tool-approval requests can carry exact invocation arguments in
`_meta.tool_params`, identified by `_meta.codex_approval_kind: mcp_tool_call`.
The interaction bridge projects only those arguments into normalized,
bounded and redacted `invocation.arguments` for read-only display. Other
metadata remains private, and missing context is not reconstructed from tool
history or message text. The elicitation response remains independent of the
displayed invocation arguments.

Empty MCP form schemas project as an Allow/Cancel confirmation. Nonempty
supported form schemas project into normalized typed fields, including required
state, defaults, bounds, and supported formats. The broker replaces field and
choice identifiers before publication; response validation and reconstruction
of native property names stay server-side. Unsupported schemas fail closed
instead of using a JSON editor. Other compiled backends intentionally omit the
new `form` capability.

Regenerate or check the baseline with:

```sh
env -u NODE_ENV npm run generate:codex-protocol
env -u NODE_ENV npm run check:codex-protocol
env -u NODE_ENV npm run build
env -u NODE_ENV npm run check:codex-generated-runtime
```

Protocol generation is a deliberate dependency update, not a startup action.
The ordinary build performs the generated-runtime check after compiling the
server; the explicit command above is useful when auditing that emitted binding.

## Runtime and transport generations

The backend runtime creates one shared RPC facade, server-request router,
interaction bridge, model/catalog service, native ownership registry, and
driver factory for each tenant/principal/backend instance. Each attached Sedes
thread claims its native Codex thread within that runtime. Configured profiles
share one client generation; they do not create one app-server per logical
thread.

Transport loss, owned process replacement, external endpoint replacement, or
an unrecoverable RPC condition retires the client generation. Stale responses,
server requests, interactions, and channels from that generation are rejected.
The replacement initializes independently, and attached actors establish a
fresh normalized projection. The persistent runtime validates the routed
request before keeping it pending. Valid requests can wait for their owner
and replay on reattach. Unsupported modes and invalid parameters settle at the
native connection before they can occupy pending interaction capacity.

During resume, the runtime tracks unscoped status hints independently of
turn-scoped lifecycle evidence. A snapshot that identifies an active turn
retains that identity through active or idle hints and unrelated completions.
Its matching completion can settle the turn without granting new Stop authority.

Codex can [repeat an in-flight item's start](https://github.com/openai/codex/pull/67320)
when attaching to an active thread or reading back managed TUI settings.
Codex runtime protocol 6 carries the resume response sequence on the following
`item/started` notifications for that thread. Independent updates such as
read receipts can arrive between those starts. A validated response that
arrives after cancellation or timeout still identifies the replay for other
subscribers. The original caller stays canceled or timed out.

Local and remote runtimes match each unfinished item's identity and start
time against the live projection, including parallel tools and messages
already present in the initial history. Each item can replay once per
response. Sedes keeps its streamed text and applies subsequent deltas.

Only reads with an explicit safe-retry contract are replayed after connection
loss. A sent mutation stays governed by its method-specific delivery
classification and durable recovery evidence. Reconnection never makes it
safe to repeat automatically.

An owned remote process keeps its applied executable and startup variables while
running. After it parks or exits with cleanup proved, its next use samples the
saved launch configuration. The host checks the original backend grant generation,
native-store identity, retained outcomes, pending interactions and managed TUI
before replacing the parked owner. Main checks its durable operation receipts
before attaching the same client facade to the new runtime. A withdrawn launch
contract stops autonomous retries of the old process.

Transport implementations also own their generation boundaries:

- Owned stdio probes the executable, verifies that initialized app-server has
  the same semantic-version precedence, owns the process group and native-store
  lock, and releases the lock only after killing the process group.
- Local and sidecar-hosted UDS capture the assured owner/mode/socket identity
  and fence a replaced endpoint. A final owned symlink is allowed only between
  canonical owner-only directories and directly to an owned `0600` socket;
  alias and target identities are both revalidated. The configured selector
  remains the native-store/accounting namespace input.
- TCP/WSS resolves a fresh capability bearer for each generation and limits it
  to the Upgrade header.
- If graceful shutdown of an external client fails, Sedes can retire that
  generation after forcing the client channel closed and confirming closure.
  An idle runtime can then reconnect on demand. Unconfirmed closure keeps
  admission fenced.
- Persistent SSH execution owns its provider runtime on the sidecar, retaining
  exact runtime/session identity and bounded receipts through main/carrier loss.
  Read-only RPCs use transient responses and the native client's existing
  concurrency limit, without an additional relay queue; they do not
  enter the mutation receipt ledger or require a delivery acknowledgement.
  Session reattachment preserves typed provider, delivery, and protocol errors
  across the sidecar and maps their native generation to the current application
  attachment. The sidecar validates the listed turns and omits their experimental
  metadata when assembling the plain initial resume page. A newly created
  paginated session can reject history reads before
  its first message; only the existing exact unmaterialized-thread classification
  permits an empty idle projection after same-generation metadata confirmation.
  Other read failures remain errors. The retained read creates no mutation
  receipt. If it reports an active thread, the conversation then uses the
  ordinary tracked native resume to recover unfinished items that stored
  history can omit. Codex keeps the settings of the subscribed session.
  A successor service that no longer holds the retained runtime proves that
  runtime retired with its predecessor. The supervisor stops retrying, never
  ensures a replacement under the old identity, and reports
  `provider_service_replaced`. A loaded handle then vouches for
  provider-replacement retirement only while no submit, steer, compact, Stop,
  interaction, goal-feature or durable runtime receipt remains unresolved.
  If the native subscription must be recreated, resume includes the existing
  thread's saved security settings after checking the current installation
  policy. An idle thread or an entry in native loaded-thread inventory does not
  prove that its former subscription settings survived a UDS disconnect.
  Settings notifications newer than an in-flight resume response take
  precedence in the retained session cache.
  Mutation admission accounts for actual queued input and retained outcome
  bytes instead of reserving a maximum-size response for every request. Four
  native mutations may run concurrently. Already running calls retain their
  outcomes even if completion crosses the storage admission threshold; further
  dispatch is refused until usage falls. Main commits correlated delivery
  evidence before acknowledging the host, and an acknowledgement delay does
  not delay an already recorded result.
  The byte threshold measures serialized retained data, not process RSS; it is
  an admission watermark, with bounded headroom for already running mutations.
  Thread notifications, receipts, and pending question/approval replies use
  independent ordering queues within that runtime. A slow thread cannot delay
  another thread's metadata read or mutation response. Each thread still
  receives its preceding notifications before its snapshot receipt; lifecycle
  and unclassified events fence all threads. Operation/request affinity maps
  are bounded, and completed queue tails are removed.
  Model, experimental-feature, skills, and permission-profile catalog reads
  wait for runtime-wide barriers, without waiting for thread output. Thread
  inventory reads retain the conservative runtime-wide fence.
  Provider connections use the admitted host-local transport. Optional workspace
  operations retain independent grants; external daemons remain operator-owned.

Codex model catalogs are cached per ready daemon generation. Skill catalogs
are cached separately for the exact workspace and principal preference
revision. Opening or retrying the skill picker requests `skills/list` with
`forceReload: true` through the existing Codex connection and preserves the
model cache. Equivalent concurrent refreshes share one request; an older
ordinary skill read joins its superseding refresh before publication. The
`skills/changed` notification invalidates only skill entries. Generation
changes invalidate both caches, and unavailable daemons are not started by a
picker read. Explicit refresh failures reach the picker for retry, while
ordinary presentation reads can still expose models with unavailable skills.
Selected-skill draft hydration requests an ordinary read, including the read
after choosing a picker entry; it does not force another native rescan.
Archived threads use their retained presentation catalog without a refresh.

The operator-facing ownership and route requirements are in
[Supported topologies](../../operator/backends/codex.md#supported-topologies).

## Native thread creation and binding

A new Sedes draft has no native Codex ID. On first send, Sedes:

1. records a durable creation attempt and exact settings/input fingerprint;
2. calls native `thread/start` once;
3. durably binds the provider-assigned thread ID;
4. applies the Sedes title through the separate recoverable rename path; and
5. sends or reconciles the first input.

If the native response is known, Sedes retains the returned thread for exact
binding recovery even when later persistence fails. If the result is unknown,
it neither lists arbitrary threads and guesses by title, workspace, time, or
content nor calls `thread/start` again.

New ordinary Sedes-created threads request the exact native
`historyMode: "paginated"` storage contract. If the provider or store rejects
it, creation fails truthfully; Sedes does not retry without the field or fall
back to legacy storage. Imported and attached threads retain their persisted
mode. Native forks inherit the source thread's provider-owned mode.

## History and event projection

Sidebar Archive on a remote Codex runtime borrows the existing carrier and calls
`runtime.lookup` and `codex_runtime/2 runtime.prepare_thread_archive`. The host
checks the current controller and target policy, native workspace, terminal,
turn, goal and materialized history before releasing that thread's subscription.
An archive request on an existing carrier has recovery-only authority. The
sidecar checks the installed backend and target grants before inspecting the
native thread or releasing its subscription, including when the underlying
connection normally also accepts new work. A parked owned process can provide
existing cleanup proof. A carrier loss after observing work keeps the thread
visible until the host can verify it.
An external app-server can survive a missing sidecar registration or an
unavailable local supervisor. Sedes connects to the configured external endpoint
to read the target without creating a native session or changing subscriptions.
With an empty remote registry this uses `codex_runtime/2 runtime.inspect_external_archive`.
A verified absence of the configured Unix socket or a refused native connection
can establish that the endpoint is offline. If Sedes cannot reach the sidecar,
authenticate the connection, or verify the endpoint identity, archive remains
pending until it can inspect the thread. Once a registered runtime or the
verified external endpoint confirms release, the main server rechecks the
inspected binding. It can then settle a successful turn start or steer from an
earlier runtime of the same backend. The submission observation identifies the
exact application operation. Its backend correlation matches that operation
or the one linked Steer attempt confirmed by the queue. A timed-out Steer can
also settle on this evidence. Each attempt keeps its own replay proof on the
same observation.
Competing claims or a conflicting stored proof keep the receipt pending.
Ordinary receipt processing uses the same checks. The database transfers the
replay proof under the original runtime and wire operation IDs atomically.
The final archive check covers outstanding receipts across every runtime.

A recorded native Steer timeout can also close after the user dismisses or
resets the exact failed input, or the replacement Queue entry is cancelled
or accepted. Sedes verifies generation, operation links and final queue
state and checks for conflicting observations. The ledger retains the wire
fingerprint to prevent replay. Closing the timeout does not prove delivery.

Only a registered remote owner that confirms release can distinguish a
different runtime's reserved `turn/steer` from its own. For this archive
attempt alone, Sedes can disregard such a reservation if the tenant,
principal, environment, backend, thread, profile and native binding match.
The Steer receipt and fingerprinted queue abandonment marker must identify
the same operation and Force reset, including its affected thread and exact
failed queue entry acknowledged by that reset. For a linked resend, Archive
follows the durable link to the original Steer and checks both IDs for
conflicting submission observations. A manual Steer of a queued input
has a separate operation ID. Archive can connect these IDs only through
the exact link saved on the queue entry. A competing claim, acceptance
or submission observation, or any recorded outcome prevents this exception.
Sedes checks the evidence again at inventory commit. Unregistered external
inspection and offline preparation cannot grant the exception.

The ledger keeps the wire identity and reservation under the original
runtime. It still counts toward capacity and prevents runtime compaction.
The abandoned Steer cannot be resubmitted. A late native reply remains
recordable, and a success conflicting with reset cannot be transferred as
accepted. Abandonment establishes neither delivery nor non-delivery.

After the local commit, native archive synchronization can use a ready normal
connection or wait within its deadline for a normal connection already being
established or scheduled. A recovery-only connection can verify the thread but
has no authority to send a native archive mutation.

Archived threads use a dedicated history reader instead of an execution
handle. Opening, paging, and locating turns issue only `thread/read`,
`thread/turns/list`, and `thread/items/list`; they never resume a native
session, acquire agent-tool credentials, or replay execution settings. The
reader retains transport residency until close, without claiming native
thread ownership. Its capabilities expose history and output artifacts only.

Each reader captures one bounded normalized head. Legacy history retains its
complete native read for local paging. Paginated history retains the native
head boundary and private cursor key; older pages and targeted lookups start
from that captured boundary. Generation changes and observed native session,
history mode, update timestamp, or status changes invalidate further native
acquisitions. Closing or cancelling a read releases its waits without native
unsubscribe or session mutations.

The history projector maps strict app-server items and live notifications into
normalized user, assistant, reasoning, tool, compaction, and status items.
Native thread, turn, and item IDs and rollout paths stay server-side. One
established history baseline plus live subscription feeds the actor's shared
projection.

An independent command, MCP tool call, plan, reasoning item or assistant
message on the active turn can update that baseline incrementally. Sedes
reprojects the item and other open streams in source order and accounts for
both native and normalized bytes, including reserved image capacity. After
the update it checks outstanding previews for images saved by other readers.
Sedes processes the full history window when a change affects other turns,
item identity or visibility, or might require a smaller window. The next
full install checks the normalized byte count against the live window.

When processing buffered notifications, Codex yields to other server work
between complete events after 32 entries or 8 ms. The RPC reader prioritizes
replies to outgoing requests and keeps yielding during pending user approvals.
During paginated catch-up the bounded queue
remains active across yields and still rejects overflow and stale sequences.
This budget does not interrupt an individual event.

These notification and history rules are private to Codex. Shared UTF-8
accounting and completion replay preserve the existing event, payload and
ownership contracts for Pi, Claude, Grok, OpenCode and Antigravity.

The native `contextCompaction` item proves a compaction boundary but carries no
summary content. Codex therefore projects a normalized compaction item without
the optional summary; the browser shows a static marker rather than expandable
boilerplate.

Codex's explicitly ordered reasoning-summary parts remain separate from
detailed reasoning content in history and live updates. Summary activity may
send those parts without detailed reasoning or tool payloads.

Model-provider authentication recovery notifications are transient execution
status, not transcript mutations, durable history, account identity, or
app-server transport health. Sedes closed-validates their native thread and
turn attribution, consumes them only for the matching conversation, and emits
bounded normalized warning and success notices with Sedes-owned text. Native
provider identifiers and provider-authored recovery messages remain private to
the Codex backend. Pi, Claude, and Grok require no special disposition because
this reuses the existing backend-neutral runtime-notice contract rather than
adding a capability or browser protocol shape.

Sedes branches on the exact closed `historyMode` discriminator.

### Legacy history

Attachment obtains one complete native resume and retains that provider-private
thread as authoritative history. Sedes projects only the newest bounded
normalized window and serves older normalized pages locally from opaque native
turn-boundary cursors. Projection is whole-turn and byte-adaptive. A single
turn that cannot fit the normalized page contract fails only that read.

Legacy page reads never call native turn/item list routes or reread the
rollout. Cumulative conversation size is not an independent rejection budget;
shared carrier, per-field, per-turn, normalized snapshot, and page bounds still
apply.

### Paginated history

Attachment resumes with turns excluded and requests a bounded descending page
of `notLoaded` turn shells. Sedes hydrates each shell backwards from the exact
inclusive item cursor returned by that resume, restores normalized ascending
item order, retains only the current native/normalized window, and keeps
provider cursors in an authenticated provider-private cursor. Matching
post-resume transcript notifications enter a count- and byte-bounded catch-up
journal while hydration runs. Sedes installs the cursor-bounded snapshot,
replays that journal through the ordinary live reducer in inbound order, and
then switches to direct live delivery. Active output therefore does not require
or wait for a quiet interval. Older pages use `thread/turns/list` plus exact
per-turn hydration as request-local work and release each page after projection.

When Sedes has followed an active visible turn through `turn/completed`
(`completed`, `interrupted`, or `failed`), the contiguous live notification
stream already supplies the terminal status and final items. A summary-only
terminal can use the observed items once each streaming item has completed.
Sedes publishes the turn result and transitions directly to the resulting run
state without issuing a post-turn `thread/turns/list` or `thread/items/list`
history read, while preserving newer raw activity that has already arrived on
the same notification rail (including across asynchronous generated-image
publication). An opening voice sentence keeps playing cleanly, and the terminal
voice notification still waits for recognition-target settlement when required.
Before a subsequent `turn/start` or `thread/compact/start` on a paginated thread
whose idle transition came only from live notifications, Sedes runs one
metadata-only `thread/read(includeTurns: false)` admission check immediately
before dispatch, rejecting `active` as `codex_turn_already_active` and requiring
reconciliation on `notLoaded` or unexpected `systemError` (while preserving
retries after a known failed turn), then synchronously re-validates generation,
projection, and intake-level activity with zero awaits before writing the RPC so
a queued or manual Send or Compact cannot accidentally steer or abort an
already-active turn whose `turn/started` notification is still in transit. An
accepted (or outcome-unknown) paginated `thread/compact/start` re-arms that
idle confirmation check for subsequent mutations. Because stock Codex's
`thread/compact/start` returns an unattributed `{}` acknowledgment before
`turn/started` arrives, Sedes does not synthesize a client-side pending-compact
state machine ahead of native turn activity (matching legacy mode).

Older-page cursors reuse the exact provider cursors established on attach
while any attached turn (or its immediate successor) remains in the retained
window. Once live completions evict a live-only turn past that boundary, Sedes
issues an authenticated fixed-size turn-digest cursor (`paginated_from_turn`)
and resolves it lazily only when a caller actually requests older history,
walking descending `notLoaded` turn shells without hydrating intervening turns
while carrying exact, bounded cursor-cycle and seen-turn validation across the
seek and page hydration phases. If the anchor is missing from durable history, a
scan exceeds its bounded safety ceiling before finding the anchor, or a provider
page loops back across skipped turns, the history read fails closed. Cursorless
paginated `history()` reads capture their boundary snapshot before awaiting
durable artifact projection so concurrent live rollovers cannot silently drop
the continuation cursor. A summary that leaves a streaming item unresolved, a
full terminal view that drops an observed item, an unobserved `turn/completed`,
a non-retryable `error` notification, or a lost provider connection still
requires authoritative recovery.

Older-page reads keep the exact paginated adapter and daemon generation that
issued their cursor. Ordinary live-tail projection installs do not invalidate
that authority. Reestablishment, invalidation, close, or a daemon generation
change rejects an in-flight page, including after an artifact capture wait.

Repeated cursors, wrong-turn items, malformed shells, catch-up overflow or
sequence contradiction, undecodable catch-up input, generation changes, and
history-mode changes fail closed. Sedes publishes no partial page and does not
fall back to a full compatibility read. A detached active paginated thread is
retryable instead of silently omitting its in-memory active turn. Ordinary
detached `notLoaded` metadata resolves from the bounded durable head;
`systemError` remains unavailable. During attached active resume, a one-row
durable-head check distinguishes a persisted active turn from an in-memory
overlay. Sedes hydrates the former and retries the latter until an authoritative
item source exists.

Codex can retain abandoned durable turn shells with native `inProgress` status.
Sedes does not rewrite the provider store or reject an otherwise readable
paginated transcript. At projection time it preserves only the newest
`inProgress` shell when thread metadata is active and projects every older one
as interrupted. Idle and `notLoaded` metadata project every historical
`inProgress` shell as interrupted. Older pages and terminal head refreshes use
the same rule, so an abandoned shell cannot manufacture an active run or a
Stop/Steer target.

Tool items in an interrupted turn keep Codex's own status. Codex gives no
exact per-item evidence that Stop aborted a call, and a background terminal
can outlive its turn and complete later.

Authenticated boundary-only turns are discarded as each native page is
inspected. A request-local deadline bounds a long hidden-only seek without
retaining intervening pages.

Cold thread metadata reads, resume/retained-session attachment, and history RPCs
allow up to 60 seconds, including across SSH or outbound sidecars. Paginated
bootstrap, older-page acquisition, and detached-head loading each retain one
60-second aggregate deadline; a new page does not restart that deadline.
The outer thread-stream runtime acquisition allows 90 seconds for backend
setup and history loading. Caller cancellation still ends its wait and late
acquisitions are released. The best-effort current-head refresh keeps its
one-second deadline; routine controls, mutation receipts, catalogs, and
discovery keep their existing budgets.

### Targeted lookup and limits

Targeted turn lookup does not reuse older-page acquisition. Legacy scans the
retained native turns and projects only the match. Paginated scans descending
`thread/turns/list` shells under the caller's candidate bound, tests their
derived application identity without hydration, and calls filtered
`thread/items/list` only for the match. Exhausting the provider cursor proves
absence; reaching the candidate bound is a distinct result. Per-RPC deadlines,
cursor-cycle checks, cancellation, generation fencing, exact item filtering,
and whole-turn projection still apply.

One turn may contain at most 20,000 native and projected items, and the retained
normalized window at most 100,000 items. These limits admit long-running tool
and collaboration turns. The 16 MiB backend page and 32 MiB normalized
snapshot/page limits remain the effective content ceilings.

Fork checkpoints and reconciliation use mode-specific provider evidence.
Legacy acquires one complete native thread and scans targeted identities.
Paginated uses bounded turn shells and exact item filters and never requests a
full compatibility history. Exact paginated reconciliation follows the finite
provider cursor chain with caller cancellation and one deadline per RPC, not
one transcript-age deadline for the full scan. Each hydrated turn is inspected
and released before the next.

## Asynchronous question items

Codex 0.153 can attach structured, nonblocking follow-up questions to an
`agentMessage`. The C1 codec validates the native producer contract before
projection: `questions: null` means an ordinary assistant message; a non-null
value requires `delivery: "async"`, at least one question, an exact closed
`{ title, options }` question shape, a nonblank title, and either `null` or a
nonempty list of nonblank options. A missing field, extra key, empty value, or
questions attached to another delivery mode fails closed at the native item
boundary and follows the existing history/live recovery path. Native fields
and delivery metadata never enter the normalized item contract.

A valid native item always retains its ordinary bounded assistant text. When
the structured value also fits the normalized `nonblockingQuestions` payload,
the projector attaches that typed assistant-item facet. It admits at most eight
questions and eight options per question, with 4 KiB UTF-8 titles, 2 KiB UTF-8
options, and a 48 KiB total payload. A valid native value exceeding these bounds
omits the entire facet while preserving bounded assistant text. Questions and
options are never truncated or synthesized.

History and live input share the same projector and stable normalized item
identity. New live items open durable, principal-owned question requests, one
request per emitted batch. History hydration does not manufacture pending
requests or notifications. The source identity remains after resolution so
replay cannot reopen a sent or dismissed batch. Open requests survive later
ordinary messages, turn completion, browser reload, and server restart.

A pending-only notice and Questions tab beside Prompts open the same panel above
the composer. It presents requests oldest first with previous/next navigation;
it does not dim or block the conversation. Preset choices immediately send that
question's answer. **Other…** reveals custom input; a question without presets
uses **Write an answer…**. Answering part of a batch removes only the answered
questions, retaining stable original indices for the rest. Request revisions
protect concurrent answers and dismissals. Finishing or dismissing a request
advances to the next; resolving the last closes the panel and removes both
entry points. Navigation preserves unfinished local answers.

Sedes validates answer indices against the durable pending request and builds
ordinary user text from the authoritative question titles, using an explicit
`User responded to a question:` prefix and `Question:` / `Answer:` labels.
Admission, response provenance, and partial resolution share a transaction.
Retries cannot enqueue the same answer twice. The composer draft is untouched.
The shared delivery gateway can steer an eligible running turn even with
ordinary work waiting. It starts an idle submission or queues the answer
when immediate steering is unavailable, preserving ordinary queue order. The
browser displays an immediate Sending row, then reconciles the admission
receipt with queue and transcript events using the delivery operation identity.
Confirmed delivery status remains visible until the transcript supplies the
matching message; the browser does not infer a steer from merely clicking Send.
**Dismiss** silently clears the request's remaining questions.

The application stores a typed `question_response` origin with the answered
question/answer pairs and source identity. The existing authenticated delivery
operation links that immutable metadata to provider history, allowing a compact
**Question answered** transcript disclosure after reload. Metadata lives in
Sedes, not in a new provider-native field; a fresh import without the Sedes
records retains the ordinary text but cannot reconstruct the special styling.

Neither action calls a provider answer API, enters the blocking interaction
broker, holds a turn open, or sets `waiting_for_input`. Native
`item/tool/requestUserInput` remains the separate blocking questionnaire path.
New committed requests can emit the opt-in `question.requested` notification
without exposing question or answer text. Partial answers and dismissals do not
emit another notification.

Codex advertises `nonblockingQuestions: true`. Pi, Claude, and Grok explicitly
advertise false and never infer questions from prose or map existing blocking
interactions to this facet. The former `codex.async_questions` provider feature
is removed; pending questions use the shared application workflow.

## Delivery and interaction routing

Codex projects the common immutable delivery snapshot into native user input.
Ordinary files use the authenticated staged-path manifest. Images use
`localImage` only when the selected model supports native image input, because
that item already contains the usable path. Otherwise images remain in the
staged-path manifest so a text-only model still receives a file path.

An operation-scoped client identity maps native user messages and steering to
the shared `deliveryOperationId`. Sedes restores original text, context, Tasks,
and attachment cards from that snapshot. Exact persisted
`userMessage.clientId` evidence can prove acceptance, prove absence only after
a stable terminal scan, or preserve uncertainty. It never falls back to fuzzy
text/time matching. Interrupt, rename, and action reconciliation use
metadata/current-head evidence instead of rebuilding a normalized transcript.

Sedes durably admits multiple exact-target Steer intents and invokes
`turn/steer` serially, ahead of ordinary work waiting for the next turn.
The handle validates model policy and provider generation for every Steer.
Only inputs containing images refresh `model/list` to decide how to send
those images. Other Steers leave cached image support intact. The handle
checks the target again after any model and skill lookups. It waits during
a blocking interaction or while Codex reports activity without a unique
in-progress turn.

The adapter authorizes retries of the same Steer with
`steerRetryAvailable` on transient failures of those read-only lookups
and on specific transport failures proved unsent with a reusable operation
identity. Image and skill lookups spend the input preparation retry budget.
The RPC timeout remains 10 seconds. A lost response after dispatch of
`turn/steer` leaves delivery uncertain and requires reconciliation.
For both `turn/steer` and `turn/start`, an unexpected remote error, a reply
for a different method, or a conflicting prior receipt likewise requires
reconciliation. A refusal for receipt capacity proves that this new operation
was never dispatched because the runtime checks for a prior identity first.

Only a timed-out `turn/steer` write can qualify for one automatic resend.
Between 30 and 60 seconds after the timeout Sedes checks for the original
message in complete history and confirms that the exact target remains
active. With paginated history it rechecks the newest items for the original
message. Streaming output can change while this check runs. A gap between
the new page and the original scan prevents a resend.
A persistent runtime must have recorded the native timeout in the
current generation. An outstanding request, an acknowledged Steer awaiting
its item, conflicting evidence or an unsuccessful history read prevents
the resend. Sedes reserves a fresh operation ID before the attempt and
checks the live projection, runtime receipt and queue again immediately
before writing. Either exact message can confirm delivery. Both copies
can reach the model if the first one was still pending.

Codex exposes no normalized operation to retract a Steer
after that provider boundary. If the exact reviewed invalid-request response
proves that no active target remains or the expected turn changed before
acceptance, the adapter classifies that rejection so Sedes can preserve it as
ordinary next-turn queue work. A `turn/steer` overload reply with code
`-32001` and disposition `rejected_not_accepted` permits a bounded retry
of a user-requested Steer. Agent results retry with backoff while their
target is active. Other automated Steers fall back to Queue immediately
on that refusal. The runtime records the rejected attempt and
reserves `turn/start` separately for the same operation ID. Manually
promoting an existing Queue entry to Steer remains a single attempt.

A `turn/steer` response only admits the input to the active turn's pending
input. Codex records it (model history, then the `userMessage` item with its
`clientId`) when the turn loop drains that input, before the next model request.
Codex enables `instant_interrupt` by default, so a Steer can preempt
the current response and reach that drain immediately. Sedes uses the same
item evidence in either mode; a fast native drain is not a new Sedes turn. The handle therefore returns `pending_materialization`
unless the exact authenticated item is already in its projection, and the
shared queue waits for that item's `completionCorrelations` evidence; a replay
upgrades to accepted once the item appears. Several Steers can await their
items at once: the handle keeps one record per application operation, and the
shared queue sends the next `turn/steer` as soon as the previous one returned,
still one call at a time through the actor's mutation mailbox. Codex drains
the turn's pending input in order, so their items appear in the order sent,
often several at one drain. Each resolves on its own item. Ordinary Send and
Queue work waits for authoritative settlement and resolution of all admitted
Steers, including those that passed earlier queued work.

Reviewed 0.153.0 behaviour for input that was admitted but not yet drained:

- `turn/interrupt` (`abort_all_tasks`) takes the active turn, aborts its task,
  persists and delivers `TurnAborted`, and only then clears that turn's pending
  input, with no event; the `{}` response carries nothing. Pending input
  belongs to its turn, so it is never carried into a later turn and never
  starts one; only inter-agent mailbox work can start a turn afterwards. A
  compact, review, or shell turn that replaces the active turn, a guardian
  abort, and shutdown drop it the same way.
- A turn that completes or fails drains it first: leftover input is recorded
  in that turn before its terminal event, even if not sampled, so it is
  accepted.
- Codex persists every item of a turn before its terminal event and keeps the
  thread active until it has handled that event. Legacy `thread/read` reads
  the flushed rollout and reports an in-progress turn only while the thread is
  active; paginated lists read a projection updated synchronously with each
  write.

For a turn target, the queue gateway supplies a predicate that projects
each candidate backend turn ID under the original backend instance and
application thread binding. Legacy history checks the native thread and
turn together through that predicate. A fork and its parent can carry the
same provider turn ID while the projected targets remain distinct.
When the complete legacy read shows that turn terminal, or stable paginated
absence cuts were taken while the thread was neither active nor failed, and
no `userMessage` anywhere in the thread carries the Steer's client identity,
the Steer reconciles `not_accepted`. A withdrawal follows the
[Stop rule](../backend-integration-contract-rules.md#interactions-input-and-interruption)
and requires a decision. Only proof that the exact target completed
normally permits the `unusedCompletedTurn` hint. If every attempt has
that proof, Sedes can return the original unacknowledged row to ordinary
Queue once. A disconnect or a server restart mid-write qualifies for this
recovery even though neither permits a second live Steer. Any Stop,
acknowledgment, interrupted turn or missing evidence vetoes this fallback.
An in-progress or missing target turn, an unstable or unavailable read, or a
duplicate identity stays unresolved. A matching item is accepted with its
turn, which is how a Steer Codex drained before Stop stays with the stopped
turn. Each pending Steer reconciles by its own client identity, so after Stop
every undrained one returns as not sent while any drained one stays.

The evidence is absence in final history, because Codex exposes no per-input
drop event. One Codex-internal path can make it wrong: an interrupt waits
100 ms for the task to stop and then aborts it, so a task that is at that
moment recording a just-drained Steer can keep it in model history (and the
rollout's model items, which later turns send) without its `userMessage`
item. The input then reaches the model in a later turn although Sedes
reported it not sent. Hooks that block a steered prompt drop it before
recording, which is correctly reported as not sent.

Server requests route only to the active owner of the matching native thread
and client generation. Command, file-change, and permission approvals become
normalized decisions. `item/tool/requestUserInput` becomes a normalized
questionnaire with private positional option mapping. Provider request IDs and
answer encoding never enter the browser contract. See
[Blocking interactions](../blocking-interactions.md).

For inventory wake, an owned app-server identifies a request by its runtime
lifetime and native ingress sequence. An external app-server can replay an
approval on a new socket, so Sedes matches the endpoint namespace, method,
typed RPC ID and validated request parameters. An external MCP form may omit a
turn or occurrence ID. If the server reuses the same RPC ID and all form
parameters, Sedes treats it as a replay and respects a later Park or Snooze.

## Generated image artifacts

The protocol defines a closed `imageGeneration` item with native
status, revised prompt, transparent-background flag, in-band `result`, and
`savedPath`. For a completed item, Sedes accepts only canonical padded base64
that decodes to at most 16 MiB and passes shared PNG header and dimension
checks. It hashes and stores immutable bytes through the common
tenant/principal/thread-scoped `OutputArtifactService` and projects only a
normalized descriptor. Native base64, `savedPath`, and storage paths never
enter normalized history, browser events, diagnostics, or logs.

The in-band `result` is the reviewed byte authority. Sedes does not read
`savedPath`; generated images do not depend on Files, attachment staging, or a
server-local interpretation of a provider path. This also applies over SSH
UDS: the result crosses the existing carrier and the sidecar contributes no
output-artifact operation. Generated images never use the path-based
[viewed-image capture](#viewed-image-capture).

Live updates and later history use the same native item identity to resolve one
immutable artifact. The browser fetches bytes through the common scoped route
and uses the shared expandable safe-raster preview. In-progress, failed,
missing, malformed, oversized, or non-PNG results remain unavailable without
exposing rejected values. This adds no generation control, dedicated download
action, or durable promotion for ordinary tool-result images. See
[Provider output artifacts](../output-artifacts.md).

## Viewed-image capture

A native `imageView` item projects as a terminal `viewed_image` item carrying
only the path's file name, and that item is never mutated. Live, history, and
page projections and their coordinate indexes reserve two source-order
positions for every `imageView`: the `viewed_image` item and an optional final
image child at its position + 1, whose item ID is the hashed coordinate with an
`image` subkey. Later items keep their order whether or not capture succeeds,
and an unused position never becomes a browser item. Publication identity, the
shared capture service, authority, and snapshot meaning are in [Provider output
artifacts](../output-artifacts.md#codex-viewed-image-capture). Capture uses the
thread's persisted binding; provider-assigned first send, retry, and recovery
reuse that durable binding, including its creation time, rather than a
provisional copy.

A completed `viewed_image` item without a retained child becomes a candidate
only when the planning pass can reserve the child's per-turn item slot and
serialized descriptor bytes. Transcript items take precedence; without room for
every eventual child, that pass schedules no capture and leaves the views
childless rather than failing, shrinking, or replacing the projection.
Incremental live appends that would need reserved capacity release those
reservations instead of forcing a resnapshot; a view whose child no longer fits
stays childless.

Capture runs outside the serialized notification queue, so a slow read never
delays deltas, turn completion, or Stop. Success enqueues a short completion on
the projection work queue. Once no notification projection is pending,
establishment has finished, and the runtime generation is unchanged, it
reprojects childless views from current cached native state, rechecks capacity,
and inserts each new child by source order, including into completed turns. It
emits every added child's `item_completed` before the affected `turn_updated`;
a duplicate emits nothing, and a child that no longer fits stays retained for a
later read. Live reprojection never absorbs a retained child that subscribers
have not received: it keeps the view childless and installs the child with its
own events.

Live projection schedules at most 32 candidates, newest first, or four during
establishment; children captured then join the baseline or follow it as
events. A candidate beyond those caps or one that failed is not retried
automatically while it stays in the retained window. History pages, targeted
turn reads, and detached reads reuse retained artifacts first, then wait for at
most four uncaptured candidates, newest first, within two seconds and return
successful children with that response. Such an explicit read or a new attach
may retry an eligible failure. Closing the handle aborts its subscriptions.

## Execution settings and feature persistence

The target defines safe defaults; the thread stores desired model, reasoning,
service tier, sandbox, network, approval policy, and reviewer. Observed
effective settings become durable authority only through declared adoption
rules. Unproven desired settings are not presented as provider-effective. Fork
eligibility requires a complete allowed tuple for the child. See
[Codex execution settings](../codex-thread-execution-settings.md).

Speed (`codex.fast_mode@3`) is the closed persistent service-tier feature: Standard, Fast (native `priority`),
and Ultrafast (native `ultrafast`). Each model offers only the tiers its
account-scoped catalog advertises, and any other native tier ID fails the
catalog closed. Goal stores one bounded objective and projects
provider-observed lifecycle status. Create, pause, resume, and clear are
capability- and revision-checked. Neither feature is inferred from model names
or provider text.

Automatic model recovery shares the principal preference, ten-second delay,
and durable one-retry allowance with ordinary follow-ups. For a live failed
turn that participated in an active Goal, the handle retains bounded private
Goal/turn evidence and resumes the same now-blocked Goal instead of sending
text. This includes native autonomous Goal turns without a Sedes submission.
The native Goal is re-read before resuming; explicit pause/clear/replacement,
limits, newer work, and connection changes invalidate recovery. Resume uses an
automatic-origin durable mutation and does not reset the objective or usage.
Uncertain delivery never falls back to a Continue message. Goal turns rearm
the allowance only on terminal success. Native Goal notifications do not expose
an exact block reason or atomic expected-goal identity, so continuity checks
cannot prove causality against concurrent changes made by another native client.

Sedes-created native threads receive the per-session experimental
`step_model_switching` flag on start/fork and provenance-qualified cold resume.
A known Sedes start owns an exact activation token; `model/rerouted` withdraws
its model authority. The adopted `turn/settings/update` accepts only thread ID,
turn ID, and explicit service tier. The persistent runtime enforces that
subset at the execution host and durably correlates publication outcomes.
Saved state and native publication have separate receipts and revisions. These
support internal recovery; the composer icon and menu checkmark show only the
saved preference. A published change applies from the next model step whose
settings have not already been captured. See
[Speed](../codex-thread-execution-settings.md#speed) for admission, idle defaults,
Goal/subagent limits, and recovery.

The thread menu's **New with same settings** action snapshots all seven
desired axes—model, reasoning effort, service tier, sandbox, network, approval
policy, and reviewer—plus the exact Sedes tool policy. It revision-fences and
revalidates that snapshot before creating an independent empty draft. Provider
history, Goal, TUI state, and runtime generation do not transfer.

## Forks and recovery

An explicit completed normalized turn resolves to a native historical boundary
and calls non-ephemeral `thread/fork` with `excludeTurns: true`. The native fork
is atomic copy authority. Sedes validates returned child metadata and exact
history mode without requesting or comparing a full child transcript. A
selected completed turn may be forked while later source work is active.

The generic thread **Fork** action uses the distinct
`latest_provider_snapshot` capability. Sedes omits both native turn-boundary
fields, so `thread/fork` captures the latest provider-persisted history at RPC
acceptance. An active copied leaf becomes interrupted in the child while the
source continues. The source may settle before native acceptance, and
unpersisted streaming token deltas are excluded. Durable lineage records
`provider_snapshot_at_acceptance` with no asserted application `sourceTurnId`.

Transcript **Fork from here**, provider `latest_completed`, and the canonical
agent `thread.fork` tool remain completed-turn operations and send an exact
native boundary where applicable.

The native fork RPC has a 60-second timeout; routine controls and discovery
keep their shorter timeout. Agent-tool forks allow 90 seconds for the whole
application operation, including checkpoint reads and post-fork work. A sent
request that times out is not retried because a native child may exist. Opt-in
`SEDES_DEBUG_DELIVERY` diagnostics report method, elapsed time, and outcome
without changing recovery.

For an exact completed-turn fork, later exhaustive discovery may adopt one
child only from authenticated operation, parent, and source-turn evidence. A
`latest_provider_snapshot` has no exact source-turn anchor, so an unknown sent
outcome is not adoptable. Discovery retains authenticated operation evidence
to quarantine a possible correlated child instead of importing it as an
unrelated thread; Sedes neither binds it nor repeats the fork.

Sedes does not call `thread/inject_items` or add any model-visible item after
`thread/fork`. Native child identity, ancestry, and authenticated creation
correlation stay private. A known child is retained for exact recovery; an
unknown provider-snapshot result is never reconstructed by listing or repeated
automatically. Historical authenticated hook-prompt boundary carriers from
older Sedes releases remain hidden during projection but are never written.

See [Native fork lineage](../native-fork-lineage.md) for the normalized lineage
contract.

## Agent-tool integration

Eligible Sedes-created local threads on owned stdio or external local UDS/TCP
receive Sedes tools through the local HTTP endpoint in Progressive or
Individual mode, on the CLI or Native surface. The CLI surface installs the
generated CLI in the shell environment policy. The Native surface adds
`mcp_servers.sedes` to the thread's start, resume, or fork config instead; see
[Native MCP presentation](../agent-tools.md#native-mcp-presentation). Progressive uses the
bounded catalog/describe/invoke flow; Individual uses live help and named typed
commands. SSH UDS uses an owner-only Unix socket only when `agent_tools_cli` is
enabled and the managed sidecar is available.

Both CLI routes expose one `SEDES_AGENT_TOOL_ENDPOINT`, one opaque encrypted
`SEDES_AGENT_TOOL_SOURCE_CAPABILITY`, the non-authoritative
`SEDES_AGENT_TOOL_CLI_MODE` presentation hint, and the built provider CLI
directory on `PATH`. The Native MCP entry runs the same executable by
absolute path with `mcp --mode <mode>`. Only the MCP child receives the
endpoint, a reference issued for MCP, and a fresh `SEDES_MCP_CATALOG_ID`.
Runtime request fingerprints record only the environment variable names.
The reference authenticates thread and ingress beneath the
server-derived tenant/principal and survives Sedes/provider runtime replacement
under the same installation key. It never enters the shared daemon environment.
Current workspace, environment, backend, inventory, policy, and exact active
Codex turn are re-resolved for every invocation. Runtime teardown aborts
outstanding use without revoking the serialized reference.

Codex can reuse a nonempty catalog for an optional stdio MCP server across
thread resumes in the same daemon. With an unchanged command, arguments and
environment, it can supply the old tools to the model without starting the
server. A fresh catalog ID on every registration changes the cache key and
grants no access. The next resume after `thread/unsubscribe` discovers the
current tools without a daemon-wide `config/mcpServer/reload`. A status query
can start the server and show fresh tools even when the first model request
used stale definitions.

Imported threads, network-disabled settings, a missing built CLI, unavailable
sidecar/capability, or unprovable isolation receive no injection. Network
access remains required for SSH CLI admission even though the endpoint is a
Unix socket. Codex shell policy removes ambient principal Tool client tokens
and mode hints before installing server-resolved values. Every request reloads
current grants; the mode hint grants nothing. Failure does not fall back to
another mode or a Native surface. Saved Agents can copy the complete
execution tuple and Sedes tool policy into a new thread. See
[Agent tools](../agent-tools.md).

Sedes adds only its own per-thread `sedes` MCP server and never edits
operator Codex configuration. Owned Windows Codex launches and managed TUI
launches preserve the same bounded Windows account-variable names as the
sidecar bootstrap, with canonical casing and ambiguous values excluded.
Explicit host/backend startup overlays remain authoritative; ambient credentials
and loader controls remain excluded. Provider-configured MCP servers use that
account environment independently of the Sedes tool presentation.
Failed MCP startup advisories publish bounded, thread- and generation-scoped
warning notices. Pending notices use the native registration scope and server
name together. Failures received while attaching are retained until the
successful projection is subscribed. Recovery clears only the matching scope
and name, and a generation change discards stale entries. Names that cannot be displayed safely receive a generic warning.
Advisories never invalidate transcript receipts or expose native error text.
Native MCP presentation fails closed on Windows
execution hosts. Principal Tool clients
use only generic management HTTP routes; they are not injected into Codex or
accepted by the SSH sidecar. An admitted client may invoke currently eligible
Codex-backed operations with exact client provenance on creation, queue/send,
and fork records. Destination work uses that thread's own Codex execution and
Sedes tool policies.

## Managed TUI integration

Managed TUI requires an external UDS or authenticated WS/WSS target whose owning
local environment or persistent sidecar provides the executable, endpoint, PTY,
and execution-policy capabilities, and the backend model policy must be
`catalog`. Sedes disables it for allowlist and denylist
policies because the interactive client can select and invoke a model without
a pre-turn authorization hook.

Before every catalog-policy launch, Sedes rechecks the exact model and effort
against an uncached live daemon catalog. The TUI resumes the selected native
thread and uses one viewer/control lifecycle shared with the browser panel. It
is unavailable for owned stdio. An SSH or outbound sidecar can host it when
the external-runtime and negotiated managed-TUI capabilities are available. See
[Managed Codex TUI](../codex-managed-tui.md).

## Contributor verification

Backend changes must follow the
[backend integration rules](../backend-integration-contract-rules.md), advance
the generated protocol baseline deliberately when required, and keep provider
protocols private. Use the generated-protocol checks above for protocol changes
and the repository's standard verification sequence for all backend-facing
work.

Live-provider suites consume authenticated provider capacity and are not part
of ordinary verification. The authorization and topology-specific guidance is
in [Opt-in live verification](../../operator/backends/codex.md#opt-in-live-verification).

Return to the [Codex operator guide](../../operator/backends/codex.md).
