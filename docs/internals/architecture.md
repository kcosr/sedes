# Architecture

Sedes is a self-hosted application layer over provider-owned coding-agent
conversations. It gives one local principal durable organization, policy,
recovery, and a normalized browser experience without making the browser or
application database the authority for provider transcripts.

This document is the system map. Detailed subsystem invariants live in the
[internals index](index.md), and backend contributors must also follow the
[backend integration contract rules](backend-integration-contract-rules.md).

## Contents

- [System at a glance](#system-at-a-glance)
- [Authority and ownership](#authority-and-ownership)
- [Identity and backend boundary](#identity-model)
- [Conversation lifecycle and projection](#conversation-lifecycle-and-projection)
- [Mutations and recovery](#mutations-and-recovery)
- [Execution environments](#execution-environments)
- [Persistence](#persistence)
- [Durable usage accounting](#durable-usage-accounting)
- [Agent tools and terminals](#agent-tools-and-terminals)
- [Client ownership](#client-ownership)
- [Security boundary](#security-boundary)
- [Related documentation](#related-documentation)

## System at a glance

```text
Browser / bundled Android or Electron client
  │
  │ normalized HTTP, SSE, and terminal WebSocket contracts
  ▼
HTTP routes and application services
  ├── inventory, drafts, prompts, tasks, automations, saved Agents
  ├── Files, attachments, artifacts, interactions, agent tools
  └── thread mutations, queueing, forks, and recovery
        │
        ▼
ConversationActorManager ── one serialized owner per active Sedes thread
        │
        ▼
AgentBackendRegistry ── normalized backend contracts
        │
        ├── Pi SDK backend ─ embedded Pi SDK
        ├── Pi backend ───── owned native RPC process, local or persistent sidecar
        ├── Codex backend ── Codex app-server
        ├── Claude backend ─ local worker or persistent SSH/outbound runtime / Claude Code CLI
        ├── Grok backend ─── Grok ACP
        ├── OpenCode backend ─ stock v2 daemon over HTTP/SSE
        └── Antigravity backend ─ owned ACP process, local or persistent sidecar

ExecutionEnvironment
  ├── Local: paths, processes, channels, PTYs, and Files
  ├── SSH: remote workspace authority, optional Codex UDS transport,
  │        managed provider workers, and optional operations sidecar
  └── Outbound: persistent HTTP(S)-connected execution sidecar

Application state
  ├── overlay.sqlite
  ├── immutable composer-attachment blobs
  ├── immutable provider-output artifact blobs
  └── checksummed terminal journals

Provider state
  └── native conversation identity and transcript, owned by each provider
```

[`src/server/backends/compiled-module-catalog.ts`](../../src/server/backends/compiled-module-catalog.ts)
is the sole shared production composition point that imports provider modules.
It compiles Pi SDK, Pi, Codex, Claude, Grok, OpenCode, and Antigravity. Shared
services depend on normalized module and driver contracts. Provider SDK and
protocol types stay in their backend modules.

## Authority and ownership

The first design question for any state or operation is who owns it.

| Concern                                                                                                                 | Authority                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Listener, state directory, network admission boundary                                                                   | Installation operator                                                                   |
| Execution environments, backend configuration, targets, and file-root grants                                           | Sedes application state, scoped to tenant and principal                                 |
| Tenant and principal identity                                                                                           | Server-side identity provider                                                           |
| Projects and their locations (workspaces): names, membership, and removal                                               | Sedes application state, scoped to tenant and principal                                 |
| Thread inventory, drafts, stashes, prompts, Tasks, Workpads, automations, saved Agents, queues, receipts, and lineage   | Sedes application state, scoped to tenant and principal                                 |
| Thread target and provider binding                                                                                      | Sedes application state; target is immutable after thread creation                      |
| Provider output artifact metadata and immutable retained bytes                                                          | Sedes application state, scoped to tenant, principal, and thread                        |
| Native conversation identity, transcript, provider settings/events, and provider process or endpoint                    | Backend/provider                                                                        |
| Location (workspace) directory paths and operations                                                                     | Selected execution environment                                                          |
| Terminal metadata, ordered history, lifecycle, admissions, and controller lease                                         | Sedes application state, scoped to tenant, principal, thread, and execution environment |
| Normalized IDs, ordering, revisions, pagination, capabilities, and interaction IDs                                      | Sedes server                                                                            |
| Pane instances and layout, density, filters, expansion, scroll position, visible stack membership, and other view state | Browser presentation                                                                    |

Production currently exposes exactly one server-derived local principal. That
product limitation does not make principal-owned state global. Repository
keys, service calls, events, queues, caches, receipts, runtimes, and file roots
retain tenant/principal scope. Browser input and provider data can never select
or replace that authority. Those boundaries allow a future identity provider
to admit more than one principal without reclassifying existing application
state; they do not provide multi-user access in the current release.

Installation policy is a ceiling. Principal, Agent, and thread settings may
choose only values admitted by the current installation configuration. When
several scopes contribute to a decision, the authoritative service resolves
and persists the effective choice instead of relying on a mutable ambient
default.

Execution environments, backend instances, targets, default selections, and
optional research providers are principal-owned SQLite configuration. The
schema-11 startup file contains installation listener/state/origin admission
only. Explicit offline import adopts prior definitions and bindings atomically;
ordinary startup never reconciles a legacy JSON file over database edits.
Settings commits desired revisions, and runtime reconciliation publishes applied
revisions and truthful failure/pending states under the same principal scope.

## Identity model

These identities are intentionally distinct:

- backend kind and target kind, which are closed compiled discriminants;
- backend instance, which owns principal-scoped provider configuration and model policy;
- target, which selects a backend instance, execution environment, and defaults;
- execution environment, which defines path, process, and operation authority;
- project, which groups locations under one principal-owned, renamable name
  and shares its Tasks and Workpads across them;
- workspace, shown as a **location**, which is one canonical directory on one
  execution environment and belongs to exactly one project;
- Sedes thread, which owns application overlays and an immutable target;
- provider-native conversation, session, turn, message, call, or cursor;
- normalized turn and item IDs, which are browser-facing identities; and
- agent-tool caller, policy, credential generation, and active-turn lease.

A provider-native conversation ID is unique only within its backend instance
and execution-environment scope. Native identifiers and cursors stay inside
the backend. They are never browser mutation authority and are persisted only
through backend-owned binding adapters.

### Projects and locations

A workspace is unique per tenant by execution environment and canonical path.
Its random ID survives removal, restore, and moves between projects, and
everything keyed by it (threads and their Tasks and Workpads, drafts, file
roots, diff reviews, templates, usage attribution, and Tool client defaults)
follows it unchanged, because a move rewrites only its project reference.
Project-scoped Tasks and Workpads reference the project instead and stay with
it. Its display name is the directory's basename and is never identity.

A project has its own random ID, never reused from a workspace, and a name of
1 to 240 characters that is editable, independent of any directory, and not
unique. `revision` advances on every change to the project, membership
included; `membershipRevision` advances only when a location is added,
removed, restored, or moved, and removal and merge check it. Equal project or directory names
never establish shared identity: only `workspaces.project_id` places locations
in one project, and same-named projects stay separate until a user merges
them. A project may be empty; it stays active and listed with its Tasks and
Workpads. Merging moves every location of the source project and every
project-scoped Task and Workpad into the target in one transaction, advancing
each Task's revision and writing a user-attributed Workpad revision for the
new scope, then deletes the source.

Membership is a database invariant. Every workspace references exactly one
project through a non-null composite foreign key, and an active workspace never
belongs to a removed project. Commit-time triggers abort inserting,
reactivating, or moving an active workspace into a removed project, and abort
removing a project while any of its workspaces is active. Per-workspace
`removed_at` checks therefore remain sufficient for admission without joining
projects. The application snapshot carries only active projects, including
empty ones, and every snapshot workspace carries its `projectId`, which must
name a listed project.

A project is a grouping, lifecycle, and sharing unit. Tasks and Workpads are
scoped globally, to a project, or to a thread; a project-scoped one is shared
by every location of its project, stays with the project when a location
moves or is removed, and is hidden while the project is removed. Agent and
Tool client access to it follows a host rule, not membership: it is reachable
from each member environment, one hosting an active location of the project,
and a project with no active location is outside every environment. Project
membership is not a separate authority boundary; see
[Project resources](agent-tools.md#project-resources). Backends receive exact
workspace and target IDs, never a project.

## Backend boundary

A backend driver projects provider behavior into normalized turns, items,
settings, usage, interactions, capabilities, and events. The server projector
assigns browser-facing IDs, revisions, order, lifecycle state, and history
bounds. The browser consumes only shared protocol types and registered,
versioned provider-feature envelopes.

Provider-specific behavior has three valid homes:

1. the backend module and its private adapter, transport, and persistence code;
2. a closed provider-feature envelope with registered server and client
   modules; or
3. an existing normalized semantic item or interaction.

Unknown backend, module, feature, and schema discriminants fail closed.
Capabilities state what is implemented and available for the exact target and
runtime generation; callers must not infer support from a provider name,
model ID, transport, or transcript wording.

Provider process topology is also private. One long-lived module runtime is
created for each tenant/principal/backend instance, but each backend may own
processes, clients, and native sessions differently inside that
boundary.

## Conversation lifecycle and projection

`ConversationActorManager` supplies one serialized owner for each active Sedes
thread. The actor:

- resolves the immutable target and a revocable execution-environment lease;
- attaches the provider driver;
- establishes one normalized projection generation;
- serializes mutations and live provider events; and
- coordinates queueing, interactions, history, and recovery.

At attach, the backend reads one bounded, internally consistent history
baseline and begins live observation without a gap. The actor's in-memory
normalized timeline is transcript authority for that process generation.
Snapshots, SSE replay, and live deltas come from that projection rather than
rereading provider history on every request.

The thread event hub updates its materialized snapshot on each normalized
event, including older-history expansion and application overlays. A browser
reattachment receives a small contiguous replay or, when cheaper, one current
`thread-checkpoint` at an atomic watermark followed only by newer events.
Fresh or expired cursors also receive a current checkpoint. This per-client
handoff does not publish a replacement into the shared hub or recapture the
provider. The client restores controls after `thread-live`, subject to actual
capability freshness and outstanding mutation receipts.

For each turn in a snapshot or history page, `summariesByTurnId` records the latest positive summary revision, including a clear. A `turn_upsert` carries its summary descriptor, and a `turn_summary_changed` event carries the text of an available revision. The checkpoint retains the descriptor. Clients recover historical text through `POST /api/threads/:threadId/turn-summaries/bodies`, supplying up to twelve turn/revision pairs and receiving an exact match or current descriptor for each. Bodies retained for reuse in a browser thread store count against its memory budget. Recreating a projection or replaying an event does not dispatch a notification.

A live backend can also supply evidence for a distinct, provider-started reply to work launched from the same thread. The actor joins that evidence to the exact successful, visible turn and checks the launching turn’s input ancestry. An eligible reply uses the principal’s **Turn completed → Send to thread** setting and the ordinary recipient admission and summary receipt. The recipient claim is shared with the submitted-turn path and persists across replay. No user submission or completion callback is created for a provider-started turn. Claude background subagents currently supply this evidence.

For an event with **Main only** enabled, the server checks the source thread’s
saved membership for the current principal after claiming the event and before
reading the reply for the recipient. Only an ungrouped thread or the saved main
can proceed. A failed lookup skips recipient delivery alone. Later group changes
neither replay skipped events nor withdraw pending deliveries. Changes to the
notification dispatch policy still invalidate pending admission.

Queue mutation receipts can arrive before older thread SSE events. The client
keeps stream revision validation separate from the newer queue and restored
draft shown by an HTTP receipt. Ordered stream updates still apply unrelated
settings, capabilities, and other application fields while preserving the
receipt's newer queue and draft until the stream catches up. A receipt does
not advance the SSE cursor or excuse an actual stream revision regression;
contradictory state at the same revision still requires recovery. Receipt
state belongs to its thread projection generation and is discarded when that
generation changes. A checkpoint replaces the displayed receipt fields, but
controls remain fenced if its thread or draft revision is older than an
unconfirmed receipt's corresponding revision.

Provider history remains the durable transcript. Runtime eviction, provider
replacement, or process restart establishes a fresh projection from provider
history. Completed compaction, changed history bounds, or contradictory native
evidence may also retire a generation. A retired generation accepts no new
transcript deltas.

Application overlays—drafts, settings, inventory, tasks, pending input,
bookmarks, and attention—are read from Sedes repositories and merged against
the current generation. Updating an overlay does not require attaching a
provider or parsing provider history.

### Events and history

Application and thread SSE streams use process-local generations and opaque
replay cursors. A cursorless application client subscribes before capture,
receives the scope's current inventory checkpoint, and then receives only
concurrent or newer changes; a fresh authoritative capture runs only when no
ready projection exists. A retained client can receive a contiguous bounded
suffix of deltas; replay loss, generation change, or overflow produces that
current checkpoint instead, as described in
[Materialized application projection](application-projection.md). Revision
checks make duplicated HTTP/SSE delivery idempotent.

Application session metadata is intentionally separate from inventory. The
small HTTP session response carries the client protocol version, CSRF token,
and installation capability metadata. React obtains authoritative application
inventory only through application SSE; an explicit point-in-time snapshot
read exists for bounded CLI and diagnostic consumers and never publishes into
or replaces a principal's replay hub. Browser-supplied replay cursors are opaque
resume hints beneath server-derived tenant/principal scope, never authority.

The principal's [text highlights](../user/settings.md#chat-formatting) have
their own revision and table. `GET /api/application/text-highlights` reads
the ordered rules. A `PUT` replaces them only at the expected revision.
After commit, a transient `text_highlights_changed` hint carries the revision
to that principal's application clients. Clients re-read on the hint, live
connection, and inventory replacement, keeping newer confirmed revisions.
Only the local Markdown renderer uses the rules. They stay out of agent
inputs, provider history, selection text, and notification payloads.

Older history uses opaque Sedes cursors scoped to principal, thread, and
projection generation. Provider cursors never enter the browser. Whole-turn,
item-count, and byte limits apply at backend, normalized protocol, replay, and
browser-window boundaries. Targeted history lookup, used by bookmarks and
deep links, asks the backend to resolve an application identity predicate
without exposing native IDs.

Pre-live stream failures are represented by one bounded normalized load-error
event when the socket can carry it. Provider error codes, paths, identifiers,
and causes remain server-private. A transport that cannot carry the control
event remains an ordinary disconnect.

### Browser projections

Browser activity mode is presentation, not transcript authority. The server
applies the requested `full` or `summary` projection consistently to initial
snapshots, replacement snapshots, replay, live events, older-history pages,
and targeted seeks. Summary mode emits bounded activity descriptors and only
explicit provider-supplied summary parts; it never derives a summary from or
serializes detailed reasoning, tool arguments, results, command output, file
content, diffs, or errors.

Optimistic composer rows are also presentation-only. Every delivery allocates
an application operation ID before local staging, and authoritative queue rows
or provider-projected user items reconcile that row only by the exact ID.
Text, timestamps, ordering, or provider names are not reconciliation evidence.

Sidebar stacks are another browser projection. Scope, search, visibility,
organization, and sorting first produce ordinary thread rows; stacking then
groups the resulting visible rows by persistent Group or project. The browser
may submit that exact ordered list of application thread IDs for a bulk
inventory impact check, but it does not submit tenant/principal authority,
eligibility, revisions, Task or stash counts, runtime state, or blockers. A
persistent Group, project, or fork family is not an implicit selector for that
operation.

## Mutations and recovery

Provider creation, delivery, steering, interruption, interaction answers, and
forking cross an external side-effect boundary. Sedes records durable operation
identity and the last safe state before making the call. Reconciliation may
classify an exact operation as:

- accepted or applied;
- proven not applied and eligible for bounded retry;
- terminally untrackable with an unknown outcome, which fails the queue item
  for the user to dismiss or restore; or
- unresolved.

Unknown outcomes are not silently retried or inferred from unrelated provider
activity. An unresolved queue head blocks later delivery so Sedes does not
fabricate ordering. A user-authorized force reset abandons selected Sedes
recovery blockers; it never asserts that provider work stopped or did not
occur.

Bulk sidebar inventory changes are application-owned rather than provider
side effects. The server derives tenant/principal scope, freezes revisioned
targets during authoritative impact calculation, and rechecks runtime and
durable blockers before commit. The preview includes each target’s source
inventory state so the confirmation can identify the affected threads. Each
bulk mutation changes all matching targets, advances the principal inventory
generation, and records one replay receipt in one SQLite transaction. A stale
revision, changed confirmation count, invalid target, or single blocker aborts
the complete database mutation. Publications occur after commit. Bulk settle
uses the same runtime and durable work checks as
single-thread settle. Tasks stay attached during park, unpark, settle, and
unsettle. Bulk archive can move or complete them.
All compiled backends share this path through the application. Bulk archive retains
isolated execution workspaces because filesystem deletion cannot join the
database transaction, and archived threads have no bulk-stack restore path.
Archive additionally takes the affected per-thread coordinator and
actor-manager admission fences in stable order and holds them through commit.
If a stream or direct actor borrower remains busy, or closure cannot be proven,
the archive does not commit. Receipt replay retires only threads that are still
archived before republishing the receipted state.

Single-thread inventory, single/family archive, and bulk inventory previews
include bounded open-Task summaries and opaque snapshots of the full scoped Task set.
Completion requires the reviewed snapshot, covering tenant/principal, affected
thread membership, and every open Task's ID and revision, including rows omitted
from the preview. The snapshot is rechecked inside the inventory transaction;
changed membership or edits reject completion before any changes commit.
Completion sets Task completion/update timestamps and advances revisions without
moving ownership. The durable receipt's existing `movedTaskIds` field records
all changed Tasks, including completions, for post-commit and replay publication.
All compiled backends share this application-owned behavior without native
provider calls. The agent archive tool intentionally offers only move/keep:
it has no reviewed-impact token and must not synthesize completion consent.

The browser's requested delivery intent and the server's admitted mode are
separate facts. Idle or failed state resolves input to Submit. During an active
turn, Submit resolves to Steer only when the backend advertises a Steer
delivery mode and its declared `steerTarget` can be proven: a turn-scoped
target requires the exact active turn, while a conversation-scoped target
requires only the bound conversation. Otherwise it resolves to Queue. Explicit
Queue stays Queue. Pi and Codex steer the exact active turn. Claude, OpenCode,
and Antigravity Steer targets the conversation at the next native opportunity.
It can join the active turn or start the next one without interrupting current
work. Grok uses Queue for active-turn input. Transitional, disconnected, stale-target, and recovery states
fail closed or retain work durably rather than guessing.

New Sedes threads exist before native creation. First send reserves creation,
binds the provider identity when known, and applies title and input through
recoverable steps. Forks use the same durable child-publication boundary; see
[native fork lineage](native-fork-lineage.md).

## Execution environments

Execution environments own path and channel semantics independently of the
conversation backend.

The local environment canonicalizes directories beneath configured roots and
owns local processes, UDS/TCP channels, PTYs, Files, and attachment staging.

An SSH workspace is admitted as a canonical absolute POSIX path beneath an
operator-configured remote root and bound to its durable ID and generation.
Ordinary admission does not run an auxiliary remote `realpath` or filesystem
probe. Availability is established lazily by the required backend or sidecar
handshake. Root withdrawal fences its leases. A newly allowed nested root can
serve newly admitted workspaces while existing leases keep their original binding.

The optional managed SSH sidecar grants a closed subset of operations such as
Files, Compare, Pi workspace tools/context, attachment staging, and agent-tool
relay, plus an explicitly enabled interactive terminal PTY. Each operation
rechecks the exact environment lease. A successful
provider handshake does not grant sidecar capabilities, and sidecar success
does not grant a provider transport. Unsupported remote operations never fall
back to local paths.

Each principal saves a single configuration document with optimistic concurrency.
SQLite projects its host policies and grant generations in that transaction.
Independent host queues deliver those policies and reconcile provider readiness.
The active attachment installs a complete snapshot and acknowledges its digest.
Admission checks the specific workspace root, feature, backend and connection
that an operation needs. The next launch of an owned provider samples its saved
launch settings. Existing turns and terminal sessions keep their owners.

SSH and outbound carriers share runtime wire version 18 and negotiated,
independent zstd frames. Their principal-owned environment setting defaults
to compression and is sampled at each attachment. Compression-only edits do
not change execution authority or retire a live runtime. Queue limits, stream
credits, and delivery classification retain their decoded-byte semantics. See
[Sidecar transport](sidecar-transport.md) for framing and lifecycle invariants.

Claude uses a digest-verified local worker or a backend-private runtime hosted
by the persistent SSH or outbound sidecar on Linux/macOS. Its SDK, CLI, credentials, and native session
store share the selected execution namespace. The remote service owns queries
across main-server and carrier loss; provider-native history remains canonical.
Runtime admission grants no Files, attachment, CLI, workspace tool, or terminal
authority. See [Claude internals](backends/claude.md).

For a Pi SDK SSH target, the SDK still runs on the Sedes host. Only the closed
workspace tools and bounded context operations cross the sidecar. This is not
a remote Pi runtime. See [Pi remote workspace tools](pi-remote-workspace-tools.md)
and [workspace files](workspace-files.md).
Native Pi instead runs its owned RPC process and native configuration on the
selected local or persistent SSH/outbound host; see [native Pi internals](backends/pi-native.md).

## Persistence

Sedes stores application state beneath `$APP_STATE_DIR`:

```text
overlay.sqlite                     application overlay and backend bindings
composer-attachments/              immutable user-input blobs
output-artifacts/blobs/             immutable retained provider-output bytes
terminals/                          retained terminal checkpoints and journal suffixes
```

The database does not contain a canonical provider transcript. Provider-owned
conversation stores and authentication must be backed up separately.

Migrations are ordered, checksum-locked, and one way. Startup validates
configuration before database mutation, obtains state ownership gates, backs
up a supported older database before migration, checks integrity, and rejects
a database newer than the running source.

The server's long-lived SQLite connection uses WAL with full synchronous
commits. It refreshes bounded query-planner statistics with `PRAGMA optimize`
after startup migration, hourly, and before closing; statistics only guide plan
choice.

An installation key supplies separate cryptographic domains for authenticated
control markers, encrypted restart-safe agent-tool thread references, and
principal Tool-client secret verification. Persisted references hold the
minimum stable identity and re-resolve mutable authority on each request. They
do not persist a runtime lease or turn browser/provider data into authority.

Composer attachments and Task/context references become one immutable,
path-free delivery snapshot before provider acceptance. Provider-native forks
copy correlated snapshots into the child scope so normalized user input can be
reconstructed without parsing provider-echoed text. See
[composer attachments](composer-attachments.md).

Provider output artifacts travel in the opposite direction. A backend
recognizes one reviewed native result and hands the common artifact service a
bounded byte source. Normalized history contains descriptor metadata, never
provider paths, URLs, base64, or storage paths. See
[provider output artifacts](output-artifacts.md).

## Durable usage accounting

[`UsageService`](../../src/server/usage/usage-service.ts) records provider-reported
tokens and cost estimates on main, independently of transcript delivery and of
any browser. Backend adapters normalize native evidence before lossy
presentation and hand it to a scoped sink; the service stores immutable
observations, selects canonical facts (additive entries sum, cumulative
checkpoints replace their series, turn allocations never add a second charge),
records gaps and conflicts explicitly, and advances one monotonic revision per
thread. Live `UsageSnapshot` values carry only context occupancy and transcript
counters.

Session and turn reports, turn-availability checks, and the principal-wide
`POST /api/usage/analytics` read are database-only and never open a backend. A
derived `usage_increments` timeline, written in the capture transaction,
records each accepted increase with its dimensions and how its time is known,
so the Usage page charts only provable times. A committed revision can publish
a generation-bound `usage_revision_changed` hint to an already-loaded actor
without mutating the transcript or creating actors.

The store, capture transaction, selection rules, backend dispositions, forks
and subagents, reads, timeline, analytics, recovery, and limitations are
specified in [Usage accounting](usage-accounting.md).

## Agent tools and terminals

Agent-tool calls use a closed internal caller union. A thread-agent caller
derives authority from the source thread, its current policy, environment, and
an exact active-turn lease when invocation requires one. A principal Tool
client derives authority from its authenticated client row, current credential
generation, policy, and explicit environment allowlist. It has no source
thread and cannot impersonate one.

Admission materializes an immutable caller, defaults, policy, and environment
grant. Later policy mutation does not rewrite already admitted domain work.
Tool-created threads, queued input, and forks persist the exact initiating
thread or Tool client as mutually exclusive provenance. See
[agent tools](agent-tools.md).

Managed terminals are separate presentation and transport surfaces with their
own admission and lifecycle. They do not relax backend or execution-environment
authority. The Codex-specific contract is in
[managed Codex TUI](codex-managed-tui.md).

Application terminal resources are independent of conversation backends and
the Codex managed TUI. A resource belongs to a thread and environment, while
browser-local panels are detachable views. One serialized terminal actor owns
the PTY, output ordering, bounded checkpoint and journal suffix, controller
lease, and gap-free attachment. Controller claims preempt the old attachment
under a new epoch; no release from another device is required. A panel close
only detaches, while explicit End waits for confirmed process cleanup and then
deletes the resource and restore state. Natural exit, failure, and interruption
remain retained for inspection.
Local environments open a main-owned PTY. Persistent SSH sidecars own remote
PTYs, their process/controller identities, and bounded retained output. Main
restart or carrier loss detaches and later reconciles those resources rather
than respawning them. Local process continuity still ends with main restart;
sidecar service restart/crash is the remote interruption boundary. Final remote
terminal output must be preserved before a safe replacement. See
[application terminal resources](terminal-panes.md).

## Client ownership

The React client maintains one reference-counted thread store per observed
Sedes thread. Multiple panes share normalized network and mutation state;
scroll position, expanded cards, open file tabs, and layout remain local
presentation. Inactive stores may be retained under bounded time, count, and
memory limits and reconnect using their opaque cursor. Client retention neither
changes provider transcript retention nor survives a browser-process restart.

Electron adds one main-process connection supervisor outside the sandboxed
renderer. It owns the app-session managed Local server and any temporary SSH
forward through one narrow native contract. Local uses code-owned packaged
server, configuration, state, environment, workspace-root, and ephemeral
loopback-port choices. Configuration and application state persist beneath the
Electron user-data directory, while the process never survives application
exit or a successful switch away. Provider executables, credentials, and
native transcript stores remain backend/provider authority.

The chooser may retain Local while a confirmed replacement is validated, but
never publishes both servers as active. Candidate failure or cancellation
restores the same Local instance; success stops Local exactly before publishing
the replacement. Browser and Android composition do not include this native
supervisor, and Android continues to own one client-local direct endpoint.

The server may separately retain an idle actor/runtime for the configured
retention interval. Server retention does not delete application data, stop
active work, or alter provider retention. One installation-owned resident actor
budget value bounds this warm state independently per tenant/principal
execution environment. Every backend and workspace targeting the same
environment shares its pool; local and distinct SSH environments do not consume
one another's capacity. New admission first retires the oldest eligible idle,
unobserved runtime in the same pool; it fails only when that pool's remaining
actors are active, observed, establishing, or fenced after uncertain cleanup.
Passive application-state reads preserve the original idle deadline rather
than extending runtime lifetime indefinitely. Eligibility is confirmed by the
actor's atomic idle-close operation; a carrier disconnect or stale coordinator
observation is not independent authority to stop a runtime.

The single-user-oriented defaults retain idle runtimes for one hour and admit
32 resident conversations per tenant/principal execution environment. All compiled backends use this same shared actor-manager and coordinator
policy; no backend receives a separate fallback or larger private product
budget. Each tenant/principal application stream maintains its current inventory
projection from normalized publications. Reconnects replay at most 32 events
within 64 KiB of encoded SSE frames; larger gaps receive one current
checkpoint. Idle application projections expire after one hour, with at most
128 idle scopes and 256 MiB of accounted projection, replay and checkpoint
bytes. The fold, checkpoint, eviction and recovery rules behind those bounds
are in [Materialized application projection](application-projection.md).
Each thread replay independently retains 4,096 events within 32 MiB, and drops
its oldest events once the retained suffix costs more than 64 KiB plus twice the
current snapshot and notices in every activity mode. A reconnect replays a suffix
only while it is at most 64 KiB or costs no more than the current checkpoint, so
those cursors already received a checkpoint. The browser keeps
up to 32 inactive thread projections for one hour within a 256 MiB serialized
desktop budget or a 64 MiB serialized Android budget; normalized object graphs
can occupy several times their serialized size in a mobile WebView heap.

## Security boundary

The HTTP listener serves the complete management UI and API for the local
principal. Exact Host and Origin validation, Fetch Metadata, CSRF, CORS,
security headers, and bounded bodies protect expected browser flows; they are
independent of client authentication. By default, production composition installs paired
client admission before protected management routes and upgrades. Public
frontend assets and the downloadable connector enable enrollment; they confer
no application authority. Built client files are sent with Brotli or gzip when
the browser accepts it (compressed once per file version in a bounded process
cache). Eligible JSON read responses and thread/application SSE responses negotiate
gzip independently under the installation-owned
`SEDES_CLIENT_RESPONSE_COMPRESSION` policy. Explicit route selection excludes
mutations, credentials, and exact-byte downloads. Finite codecs share a process-wide
two-job budget and admit at most 64 MiB of JSON input per
server; at most 64 compressed SSE streams are active per server. Every SSE event
write flushes without ending or resetting its response's gzip history, while
decoded frame limits, bounded pending queues, and downstream backpressure remain
authoritative. Shutdown ends the writer to complete its trailer; revocation,
codec failure, and slow-consumer termination destroy the stream. Content-hashed `assets/`
files are cached as immutable for a year; `index.html` and unhashed files are
revalidated on every use. Same-origin browsers use HttpOnly cookies, while
packaged clients use per-profile bearer credentials held in native encrypted
storage. A server-account CLI issues five-minute single-use codes and manages
90-day revocable credentials in a separate, installation-owned
`authentication/authentication.sqlite` database beneath the state directory.
Only the private authentication directory and database files receive authentication
permission enforcement; the shared state-directory mode is preserved. Sidecar credentials are constrained to
outbound operations and bound to connector identity, independently of host
approval and execution grants. All authenticated management clients resolve
to the existing local tenant/principal; a client cannot select either scope.

One upgrade router owns the listener's WebSocket upgrades, which Node does
not pass through Express or its HTTP timeouts. It dispatches the terminal,
managed-terminal, and outbound carrier paths by exact URL and answers any
other upgrade path with 404. A refused upgrade's socket is destroyed shortly
after its response, and a peer reset during admission closes only that socket.

Provider credentials, transport credentials, native IDs, operator paths, and
resolved secrets stay server-side. Transcript and workspace content are
sensitive user-authorized data and are not safe for logs or public exposure.
Principal Tool-client credentials authorize only canonical agent-tool routes;
they do not authenticate the management API.

Keep Sedes within one of the explicitly supported private deployment
boundaries. See [operations and security](../operator/operations.md).

## Related documentation

- [Internals index](index.md) — subsystem design and contract catalog
- [Backend integration contract rules](backend-integration-contract-rules.md)
  — normative backend contributor requirements
- [Backend internals](backends/index.md) — provider-specific lifecycle,
  protocol, persistence, and capability designs
- [Provider-owned conversation state](provider-owned-conversation-state.md) —
  transcript-storage rationale, attach projection, interoperability, and
  performance consequences
- [Developer overview](../developer/overview.md) — repository map and change
  workflow
- [Configuration](../operator/configuration.md) — operator-owned topology and
  policy
- [User documentation](../user/index.md) — user-facing concepts and workflows

## Client navigation identity

Management authentication status and pairing may include `navigationNamespace`,
an opaque HMAC of the installation's persisted key and its server-resolved
principal/tenant. Files uses it with server origin to scope local navigation
records. It contains no credential and grants no authority. Required-auth
unauthenticated status and sidecar enrollment do not expose it. An installation
that explicitly disables authentication uses its same local-principal namespace.
Changing credentials does not change the principal's navigation identity;
changing installation, tenant, or principal does. Client protocol 117 carries
the Files revision catalog contract used by this navigation restore path.
