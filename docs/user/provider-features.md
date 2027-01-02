# Provider features

Sedes gives Pi, Pi SDK, Codex, Claude, Grok, OpenCode v2, and Antigravity a
common thread, composer, pending-input, Tasks, Files, and organization
experience. Provider capabilities still differ.
The interface hides an operation when the current backend, model, topology, or
thread state does not support it.

## Compare providers

| Capability | Pi SDK | Pi | Codex | Claude | Grok | OpenCode v2 | Antigravity |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Mid-turn Steer | Yes, aimed at the current turn | Yes, aimed at the current turn | Yes, aimed at the current turn | Yes, delivered to the conversation | No; Queue instead | Yes, delivered to the conversation | Yes, delivered to the conversation |
| Stop | Yes | Yes | Yes | Yes | Yes | Yes; pending native inputs may remain unconfirmed | Yes, with confirmation when native cancellation is proven |
| Background work indicator above composer | No | No | No | Subagents and commands | No | Child sessions and attributed shells | Native commands, timers, and subagents |
| Manual compact | Yes | Yes | Yes | Yes; idle bound thread | No | Yes; exact native outcome | No |
| Exact completed-turn fork | Yes | Yes | Yes | Yes, idle source | No | No | No |
| Latest provider snapshot fork | No | No | Yes | No | No | No | No |
| Skills | Yes | Yes | Yes | Yes, eligible skills | Not currently | Explicit native skill selection | Native provider discovery |
| Structured questions | No | No | Questionnaires and MCP forms | Multiple-choice questions | Not exposed | Supported forms and questionnaires | Native choice questions |
| Provider permission interaction | Primitive prompts | Primitive prompts and tool decisions | Approvals | Permission prompts | Not exposed | Allow once or Deny and stop | Native permission decisions |
| Native image input | Model dependent | Model dependent | Model dependent | PNG, JPEG, GIF, WebP | Model dependent | Model dependent | Depends on ACP image support |
| Generated-image display | No native artifact | Native in-band raster images | Completed in-band PNG | No native artifact | Completed local ImageGen/ImageEdit JPEG | No native artifact | No native artifact |
| Remote (SSH or outbound) workspace | Managed workspace tools/context | Persistent runtime; separately granted Files/CLI | Persistent runtime; separately granted Files/CLI | Persistent runtime; separately granted Files/CLI | No | Linux persistent runtime; separately granted Files/CLI | Linux/macOS persistent runtime with separately granted Files and CLI |
| Managed provider terminal | No | No | Eligible external connections | No | No | No | No |

This table is the plain-language summary. The
[capability matrix](../operator/backends/index.md#capability-differences) in the
operator guide is authoritative and carries the exact conditions; if the two
ever appear to disagree, the operator matrix is correct.

Steer means different things per provider. Pi and Codex steer the exact turn
that is running. Claude, OpenCode, and Antigravity deliver Steer to the
conversation at its next native opportunity. It may join the running turn or
start the next one without interrupting work. Grok keeps active-turn input in
Queue.

Queue, durable drafts, stashes, Tasks, attachments in supported topologies,
saved Agents, templates, search, bookmarks, and inventory organization are
Sedes features shared across backends unless a specific input requires an
unsupported provider capability.

When a transcript contains a provider-proven compaction boundary, Sedes shows
**Conversation compacted**. The marker expands only when the provider retained
a genuine summary for that boundary. Pi and Claude summaries are expandable;
Codex boundaries are static because its native compaction item contains no
summary. Turns before a Claude compaction stay visible. Only later turns can be
forked, because Claude resumes a compacted conversation from its summary.

## Settings are validated, not substituted

The operator defines which models and settings a target may use. The live
provider catalog can also change. Sedes preserves an unavailable historical
selection so you can understand the thread, but blocks new work until you
choose an admitted replacement. It does not silently switch models, efforts,
permissions, or execution settings.

Settings are generally applied at a turn boundary. Controls may be disabled
while a turn is active or when a provider runtime is unavailable.

Antigravity threads offer **Thread actions > Antigravity mode**. Default,
Accept edits, Auto, and Plan retain their native provider meanings and are
selectable only when advertised. The choice applies before the next turn.
**Keep native mode** preserves Antigravity's current mode instead of requesting
a particular one.

## Respond to approvals and questions

Transcript command items, both the preview and expanded details, show the inner
script of a complete `bash -lc` wrapper for readability. Command approval dialogs
retain the exact provider-supplied command so you can review what is being
authorized.

When a provider needs permission or structured input, Sedes places a compact
panel above the composer in Chat or TUI. The transcript and composer remain
mounted and usable outside the panel, so you can inspect the turn or keep a
draft while deciding. There is no Sedes timeout.

For a decision, choose the primary action, an alternative, or the separate
rejection action. The chosen action submits immediately. Enter or Escape works
only when one truthful primary or rejection action is unambiguous; the panel
does not guess which choice you intended.

For a questionnaire:

1. Answer each question in order. Local answers remain while you move between
   questions.
2. Use an offered **Other** choice and note field when appropriate.
3. Leave a question explicitly unanswered when that is the intended answer;
   Sedes asks for confirmation rather than omitting it silently.
4. Submit the complete questionnaire.

MCP requests that only ask permission show **Allow** and **Cancel**, without an
empty JSON editor. When a request asks for information, complete its labeled
fields and choose **Continue**. Defaults and required-field validation follow
the request. Optional fields can be left out; a supplied **No** or zero still
counts as an answer. Invocation parameters, when provided, remain read-only
and separate from the information you submit.

Secret fields are masked while editing and use the ephemeral response path;
their contents are excluded from notices and diagnostics. Escape never stops
the active turn or manufactures blank answers; use **Stop** to stop the turn. A
visible note or Other editor consumes Escape to close or clear itself.

Focus enters the panel once, is not trapped there, and returns to the prior
meaningful control after the final request resolves. Desktop uses a compact
panel; mobile uses a safe-area-aware bottom panel with touch-sized controls.
Ordinary Tab navigation, arrow navigation, and available number shortcuts
remain usable.

A pending request survives navigation and reconnect while the same provider
runtime remains alive. A server or provider restart cannot preserve the native
callback; the provider must present the request again. After submission, the
panel remains disabled but visible until provider resolution is confirmed. A
proven-not-applied response can be tried again, while an uncertain outcome
stays in recovery rather than being submitted twice.

Codex MCP approvals show **Invocation parameters** when the provider supplies
the arguments for that request. These are read-only details of the tool call,
with sensitive values redacted. The JSON response editor is separate: an empty
`{}` response does not mean the tool was called without arguments.

Codex supports approvals and structured questionnaires. Claude supports its
permission decisions and eligible questions. OpenCode supports Allow once,
Deny and stop, and supported forms and questionnaires. Antigravity supports
native permission decisions and choice questions. Pi uses the decision panel
for supported mutating-tool approvals. Grok does not currently expose a
blocking-interaction UI.

When one thread creates another to do work, you can
[delegate eligible Claude and Codex requests](tool-policies.md#handle-requests-from-workers)
to the coordinating thread. This requires a separate grant on that thread.

## Let an agent use Sedes tools

Use **Thread actions > Agent tools…** to choose the exact Sedes application
tools available to that thread. In CLI mode, you can enable or disable access,
add or remove tools, and change the resource scope during a turn. Changes apply
to subsequent tool requests; work already admitted continues. The agent sees
added tools when it next requests discovery. Native-tool changes and changes
to the surface or mode require an idle thread.

On Android, enable [Client controls > Open link](../operator/clients/voice.md#open-links-on-android)
in a trusted thread to let the agent open an HTTPS link when you ask. Keep
the device unlocked. With **Display over other apps** access, Sedes can open
links while you use another app even if the floating bar is closed. Otherwise
keep Sedes in front and focused. Ask “Show me the link” if you only want a
link in the reply.

Presentation has two controls:

- **Surface** chooses Native tools or the generated CLI. This selector appears
  only when the target supports more than one surface: eligible local Pi SDK,
  Pi with an available CLI endpoint, and Codex and Claude threads, plus
  qualified owned OpenCode roots on local, SSH, or outbound Linux hosts and eligible Antigravity threads.
- **Mode** chooses Progressive discovery or Individual named tools/commands.
  Progressive keeps the initial surface compact and describes operations on
  demand. Individual presents each granted operation directly with typed
  parameters.

Pi SDK supports Native Progressive and Native Individual wherever native Sedes
tools are eligible, plus both CLI modes on eligible local threads. Native Pi
supports both Native modes and both CLI modes when its execution host has an
admitted CLI endpoint. Codex and Claude support both modes on both surfaces. Their Native tools come from a
Sedes MCP server that Sedes adds to the thread itself, so you do not configure
anything in Codex or Claude; the tools appear as `mcp__sedes__…` and the
provider's own permission settings apply to them. New Codex and Claude threads
start on Native tools with Individual mode; threads created before this change
keep their CLI setting until you change it. Grok supports both modes on its
single CLI surface,
so its surface selector is hidden. OpenCode supports Native Progressive through
its bundled shared MCP bridge for Sedes-created local root threads, plus both
CLI modes for qualified owned-local roots. Imported sessions and native
children cannot use another thread's Sedes tools. Antigravity supports both
modes through Native MCP and through the CLI when the execution host provides
a scoped endpoint.
An unavailable combination is omitted
rather than silently replaced with another surface or mode.

For CLI presentation, `sedes --help`, group help, and progressive catalog
discovery reflect the thread's current grants. Adding or removing a grant in
this dialog changes the next discovery request, and every invocation rechecks
the current policy. The injected mode is only an instruction to the CLI; it
does not grant access.

The **Allow other environments** and **Allow other projects** switches define
which resources enabled tools may access. Lists and searches filter to this
scope. Exact outside-scope requests are denied without an approval popup; only
you can enable broader access. The switches are independent, and neither
bypasses ownership, runtime eligibility, or provider permissions. New threads
can inherit named policy sets through Account → Environment → Backend → Agent
→ Thread; existing threads keep independent snapshots. See
[Tool policy sets](tool-policies.md) for defaults, templates, shared resources,
and upgrade behavior.

Grant `thread.set_state` to let an agent park, unpark, settle, unsettle, snooze, or wake a thread
within its tool scope. With no target, the tool uses the agent's own thread.
For example, ask “After the merge and cleanup succeed, settle the review threads
you created, then settle this thread. If anything needs my attention, leave it active.”
The agent should verify the outcome before acting on linked threads, since a quiet
thread moves immediately. A running thread uses [Park or Settle when done](organize-work.md#park-quiet-work).
The agent can cancel by setting the state to Active. A snooze takes a future wake
time and an optional reminder. The `thread.status` and `thread.list` reads show
the pending action for a running thread and the
scheduled wake time and reminder of snoozed threads.

Ask an agent with `thread.list` for snoozed threads to see when they are due
to wake and what reminders are scheduled. Ask for unseen updates to find
threads with an unacknowledged completion or wake notice within its tool
scope. For a wake notice, the agent can report when the thread woke, why it
woke, and any saved reminder.

In the **Threads** catalog, each of these tools has its own grant.

- `thread.rename` changes the title of an available, unarchived thread, even
  while a turn is running. See [Rename a thread](conversations.md#rename-a-thread).
- `thread.set_pinned` pins or unpins a thread.
- `thread_group.list` lists the IDs and names of your Groups, including empty
  Groups. Use `thread.list` to find members within the agent's tool scope.
- `thread.set_group` assigns a thread to an existing Group or removes it.
- `thread_group.create` creates a named Group and moves one thread into it.

The writes default to the agent's own thread or a Tool client's
configured default thread. They also accept a specific thread within scope.
Pin and Group changes can also apply to archived threads. Both `thread.status`
and `thread.list` show the thread's pin and current Group.

### Delegate work to another thread

For example, ask an agent to have a saved Agent review a change and report
back. The caller can find the preset with `saved_agent.list`, create a draft
with `thread.create`, then start work with `thread.send`.
The current workspace and its sole compatible target are enough. If there
are several compatible targets, the caller must select one.

When an agent creates a thread with `thread.create`, **Voice playback**
starts off, even outside the caller's Group. This also silences spoken
announcements for questions and approvals. To hear later replies, open
**Voice playback** in the thread's header or sidebar menu and choose
**Use default** or set a [playback override](settings.md#voice).

Results return to the calling thread automatically. The caller can finish
other work or cleanup and end its turn. Sedes starts a new turn for the
result if the caller is idle. Sedes skips automatic playback of the reviewer's
reply even if you enable voice for that thread. The caller's reply follows
its usual voice settings. For a one-way handoff, ask the agent to send with
`callback: false`. The receiving thread then uses its current playback
settings and the caller receives no automatic report.

By default a thread agent with `thread.set_group` adds its draft to the
caller's Group. If the caller has no Group, it also needs `thread_group.create`
to group both threads under the caller's title with the caller as main. Adding
a draft to an existing Group preserves its main thread. A matching name gets a numeric
suffix. These are ordinary [Groups](organize-work.md#create-and-use-groups)
whose names can be visible across projects. Set `groupWithCaller: false` to
leave the draft separate. Set it to `true` to require grouping or fail the
creation. Without the relevant grants, the default is a separate draft.

For follow-ups, use `thread.list` with `createdByMe: true` to find threads the
caller created, or `createdByThreadId` to find another accessible thread's
delegations. Search across allowed environments when the work was on a
different host. Both `thread.list` and `thread.status` can show the creator
and the saved Agent used. Send to the existing thread ID to keep its context.

Delegated work is evaluated under the destination thread's own policy. An
agent cannot give a newly created thread broader tools or scope than its own.
See the [Agent-tools contract](../internals/agent-tools.md) for the complete
model.

## Connect an external Tool client

External Tool clients use the same generated `sedes` CLI without inheriting a
thread policy or interactive cross-environment approval. Create, rotate,
disable, and revoke their credentials in **Settings > Tool clients**. See
[Tool clients](settings.md#tool-clients) for the one-time-token workflow and
network safety guidance.

## Check provider accounts and warnings

Runtime notices above a thread, such as Codex MCP startup failures or Claude
usage warnings, have a **Dismiss** button. Sedes keeps one copy of each exact
message and severity in that thread's current runtime memory. Repeats do not
refresh its timestamp or add another banner. Dismiss removes it for connected
clients without changing provider state or saving a permanent suppression;
a new occurrence after dismissal can appear again.

Open **Accounts** from the sidebar footer **More** menu to see the available
weekly windows, balances, reset credits, reset times, and last successful check
for configured provider accounts. Expand one account for details.

Accounts with banked resets show a count badge just before the regular reset
day, on desktop and mobile. The badge turns red when the next banked reset
expires within 72 hours. A reported expiry that has already passed stays red
until refreshed, so an old count does not appear safe again. Later or unknown
expiry keeps the muted badge; zero or missing counts have no badge. Hover the
badge or expand the account for the exact expiry. Counts above 99 display as
**99+**, with the full count in the tooltip and account details.

- **Check** asks the selected account—or all listed accounts—to run a live
  usage check through Provider Pulse; it is not merely a redraw of cached data.
- **Snapshot** records the current usage as a comparison baseline. Later views
  can describe what changed since that snapshot.
- While Accounts remains open, Sedes refreshes the displayed server status
  about once per minute and polls more quickly while a Check or Snapshot
  settles.

Quota is shown only for provider accounts that expose this capability. An
unavailable or stale result remains labeled instead of being estimated.

When Sedes or a backend publishes an active installation advisory, a numbered
**Warnings** control appears beside Settings. Open it to see the source, title,
and message for each warning. The control disappears when all advisories clear;
that does not dismiss or suppress a warning manually.

## Pi SDK

Pi SDK is the embedded option for native Pi models, tools, skills, tool-access
controls, usage, and cost reporting.

Thread controls include:

- provider and model selection;
- thinking level;
- Pi tool access: read-only, ask, or full;
- manual compact;
- native commands and skills;
- Send, Steer, Queue, Stop, and rename; and
- latest-completed or selected-completed-turn forks where the workspace shape
  supports them.

### Pi SDK workspace execution

When a Local Pi SDK target offers workspace isolation, **New thread** adds a
**Workspace execution** choice:

- **Project directly** lets Pi workspace tools operate on the remembered
  project under the ordinary target policy.
- **Writable isolated clone** creates a durable private Git clone. The agent
  can change that clone without mounting or modifying the source project.
- **Read-only project with writable home** mounts the exact source project
  read-only at `~/workspace` while leaving the rest of the private home and
  temporary directory writable. It is a live view, so outside source changes
  can become visible.

Both isolated choices start Pi in `/home/agent`, with the effective project at
`~/workspace`. The isolation boundary covers Pi's workspace shell and file
tools; provider authentication, model calls, conversation history, and the Pi
SDK remain in the Sedes process.

For an isolated thread, choose a network profile admitted by the operator:

- **Isolated** removes access to the execution host's network namespace.
- **Execution host** deliberately allows the sandbox to reach the host network,
  including loopback services, and is therefore a broader authority.

If Bubblewrap or an admitted profile is unavailable, Sedes hides or rejects
the isolated choice rather than falling back to direct project access.
Isolated Pi workspaces cannot currently fork, so fork controls remain absent or
unavailable on those threads. Direct local and supported managed-SSH Pi threads
retain their ordinary completed-turn fork behavior.

The isolated workspace survives normal worker shutdown and server restart.
Archiving keeps it by default. When archiving only that thread, you may instead
choose **Delete** after reviewing warnings for uncommitted, untracked, or
unpublished clone work. Read-only deletion removes only the private home, never
the source project.

For a writable clone, **Thread actions** also offers:

- **Import branch** to fetch its committed branch into the source repository;
- **Retain for outside use** to keep the clone and report its path for an
  explicit handoff; and
- **Delete isolated workspace…** for permanent removal after safety review.

Git import transfers committed objects, not uncommitted or untracked files.
Read-only workspaces do not offer branch import or outside handoff. See the
[Pi isolated workspace contract](../internals/pi-workspace-sandbox.md) for the
complete isolation and lifecycle boundary.

Pi tool permissions and Sedes resource scope apply independently. Allowing a
Pi tool does not grant access to another project or environment through Sedes.
Changing Sedes resource scope does not broaden Pi's read-only or ask mode.

Composer files use staged paths. A selected Pi model that advertises image
input can also receive verified native image content. Pi does not currently
produce Sedes native generated-image artifact items.

Pi can remain on the Sedes host while supported workspace file and shell
operations run through a managed SSH sidecar. Provider credentials and model
calls remain local in that arrangement, and skills stay local unless the
environment also enables bounded remote skill discovery.

See the [Pi SDK operator guide](../operator/backends/pi.md).

## Pi

**Pi** uses the installed stable Pi 1.4.0 or newer runtime on the selected local, SSH, or
outbound host. Its native configuration, provider login, skills, MCP servers,
and conversation history live on that execution host. **Pi SDK** remains the
separate embedded backend described above.

Native Pi supports Send, turn-scoped Steer, Queue, Stop, rename, manual
compact, model and thinking selection, and read-only/ask/full tool access.
Sedes application tools are configured per thread in **Agent tools…**. Other
MCP servers use the host's native Pi configuration. Read-only denies third-party
MCP calls; Ask requires approval for them. These policies also cover calls
inside native code mode.

Fork a selected or latest completed turn, including while later source work
is running. The child uses the host's current instructions. Image input depends
on the selected model. Native Pi does not offer the SDK's isolated workspaces,
a managed provider terminal or nonblocking structured questions. Native
assistant/tool images are displayed when their raster content validates.
Completed turns can show throughput when native request timing and token
evidence is complete. Remote turns survive main-server or carrier disconnects
while their persistent sidecar stays alive.

See the [native Pi operator guide](../operator/backends/pi-native.md) for setup,
MCP authentication, and recovery limits.

## Codex

Codex exposes the broadest execution-policy surface:

- model and reasoning effort;
- service tier, shown as **Speed**: Standard, and Fast or Ultrafast when the
  model offers them;
- sandbox mode;
- network access;
- approval policy and reviewer;
- manual compact;
- approvals and structured questionnaires;
- Send, Steer, Queue, Stop, and rename;
- selected-turn and latest-provider-snapshot forks;
- **Goal**; and
- an eligible managed **TUI**.

### Follow-up questions

Nonblocking follow-up questions appear in the **Questions** panel above the
composer, oldest first. The panel opens when questions arrive and when you load
a session with pending questions. Closing it keeps it closed until another
question arrives or you reload. The amber question icons in the composer and
sidebar appear only while questions are pending; the sidebar icon opens that
session's questions. A notice above the conversation also lets you reopen them.
Automatic opening leaves keyboard focus where it is, and new arrivals preserve
the request you are already answering.

In the sidebar's **State** grouping, sessions with pending questions stay in
**Needs attention** until the questions are answered or dismissed. Inline question
rows use amber while any questions remain pending and blue once all have a known
outcome. Their headers show the question icon and a shortened question preview;
expand a row for the full questions. Answered and dismissed outcomes have distinct
labels, while mixed batches are marked resolved. Older questions whose outcome
was not recorded remain neutral. A count appears only when there is more than one
question, both inline and in the composer.

Click a suggested answer to send it immediately, or choose **Other…** to write
a custom reply. Your existing composer draft stays intact. **Dismiss** removes
the current request's remaining questions without sending a message. The panel
advances after each request and disappears when none remain.

These questions do not block the running agent. They remain pending across later
messages and reloads. Archiving a session with unanswered questions asks for
confirmation and preserves them for when you unarchive. Sent answers appear as
**Question answered** entries in the transcript.

### Speed

Speed selects Standard, Fast, or Ultrafast. Availability comes from your Codex
account's model catalog, runtime support, and installation policy. Faster
speeds use more of your plan's usage.

One selection saves the preference for future turns and, during an eligible
Sedes-started turn, requests it for the next model step that has not already
captured its settings. A turn is the work through completion or Stop; a model
step is one model invocation within that turn. The step already in progress
keeps its settings. If the active update is rejected or cannot be confirmed,
the saved preference remains intact.

While idle, the lightning button toggles Standard and Fast when those are the
two available choices. With Ultrafast available, it opens the Speed menu.
During an eligible active turn, both modes open a menu above the button, so
you can select the saved Speed again. Standard uses an
outline lightning bolt, Fast a filled lightning bolt, and Ultrafast a rocket.
The composer icon and menu checkmark show the saved preference. On desktop,
the tooltip reads “Applies from the next model step. Saved for future turns.”
Mobile does not show a tooltip. The control does not report which speed an
individual step is using.

Externally started, recovering, native continuation, and managed terminal
turns have read-only active Speed.

Queued input uses the saved preference when its execution settings are frozen;
an already frozen start or retry keeps its original choice. Enabled automations
do not lock Speed. Model, reasoning, and permission changes still require a
quiet thread. Switching to a model that does not offer the selected tier
returns the saved preference to Standard.

The active update applies to this root turn. Native subagents and Goal
continuations follow native thread defaults, which synchronize when safely
idle. Continuous Goal execution may defer that synchronization. To move
ongoing Goal work to the saved Speed, pause Goal, wait for settlement, and
resume after synchronization.

### Goal

Goal stores one bounded objective with a provider-observed status such as
active, paused, blocked, limited, or complete. Open Goal next to Skills or in
**Composer options** to create, pause, resume, clear, or inspect it. Goal is provider state, not a Sedes Task or
automation.

Paused and blocked goals offer **Resume**. Limited and complete goals continue
to offer **Clear** without a Resume action.

On desktop, the control opens an anchored card above the composer. On narrow or
touch layouts it opens an inset bottom card so the full objective and actions
remain reachable above the soft keyboard. Opening an unset Goal focuses the
objective editor; inspecting a set Goal does not open the keyboard. Dismissing
an unfinished create keeps its text for the next reopen. While a Goal action is
pending, the card stays open so an uncertain result cannot be hidden.

### Managed TUI

The managed terminal is offered only for an eligible external Codex connection
using the unrestricted model catalog and an exact supported runtime, either on
a local endpoint or through a persistent sidecar that provides the managed
terminal. It is intentionally absent for owned-stdio, allowlist, and denylist
targets.

In TUI view, the normal durable composer remains visible:

- **Stage** pastes plain text into the terminal without submitting.
- **Send** pastes plain text and sends exactly one Enter.
- The mobile key bar supplies Esc, Tab, Control+C, and arrow keys.

Check the visible Codex session before using **Stage** or **Send**. With
Codex 0.180.0 you can switch sessions in the terminal even during a reply.
Terminal input follows that switch. The Sedes chat stays on its original thread.

Each terminal action uses one atomic paste frame and accepts at most 64 KiB
including framing. An oversized draft remains intact and can still be sent in
Chat under the ordinary 256 KiB composer bound. Context excerpts, attachments,
and Task references cannot be represented as terminal keystrokes, so TUI
submission remains disabled until they are removed or you return to Chat. A
resolved selected skill and plain text are supported.

Codex can display completed provider-generated PNG artifacts when the runtime
supplies the reviewed in-band image item.

See the [Codex operator guide](../operator/backends/codex.md),
[Codex execution settings](../internals/codex-thread-execution-settings.md),
and [Managed Codex TUI](../internals/codex-managed-tui.md).

## Claude

Claude threads expose model, effort, and a Claude-specific permission mode.
The installation sets the maximum allowed modes; a thread or Agent can choose
only within that ceiling.

Claude supports:

- Send, Steer, Queue, Stop, rename, and manual compact;
- native permission prompts and multiple-choice questions;
- eligible native skills;
- usage reporting;
- live background-work status and separate subagent lifecycle rows;
- ordinary staged files;
- native PNG, JPEG, GIF, and WebP composer image input;
- Tasks and context excerpts;
- Sedes CLI agent tools on eligible local, SSH, or outbound threads; and
- exact completed-turn forks while the source is idle.

Claude's Steer is conversation-scoped: it is delivered at Claude's next native
opportunity, so it may join the running turn or start the next one, and it
never interrupts work. Pending input stays visible until Claude confirms it was
incorporated. Choose Queue when you want the input held for a new turn instead.

Choose **Thread actions → Compact context** after a Claude thread has completed
its first turn and is idle. Claude summarizes its current context; earlier
turns stay visible, and **Conversation compacted** expands to the summary.
An active turn or pending input blocks compaction. If Claude
has nothing to compact, Sedes shows a notice without adding a marker.

Claude does not support active-source or latest snapshot forks,
managed terminals, plan-mode/reset workflows, or provider-output image
artifacts. The same managed Claude runtime serves local execution and the
persistent sidecar on SSH or outbound hosts.

Claude permission mode is separate from Sedes agent-tool policy. One does not
broaden the other.

See the [Claude operator guide](../operator/backends/claude.md).

## Grok

Grok uses a Sedes-owned local ACP process and exposes model and reasoning-effort
selection at conversation creation. A bound Grok thread does not currently
support changing that tuple, so create a new thread when a different admitted
model or effort is required.

Grok supports:

- Send, Queue, Stop, and rename;
- text, Task, staged-file, and admitted native-image input;
- normalized plan, command, file, web-search, MCP, generic-tool, and
  collaboration activity; and
- completed local **ImageGen** and **ImageEdit** JPEG artifacts.

Grok does not currently expose Steer, forks, manual compact, interactive
permission UI, structured questions, provider-feature controls, skills,
context excerpts, remote execution, or managed terminal workflows. Unsupported
input is rejected rather than silently discarded.

Grok's local image input and generated-image output are separate capabilities.
A model may reject image input even though completed ImageGen/ImageEdit output
can still be displayed.

See the [Grok operator guide](../operator/backends/grok.md).

## OpenCode v2

OpenCode uses stable stock `opencode2` 2.3.0 or newer on Linux (tested through
2.3.0). Sedes can own a resident
daemon or connect to an existing local server. Closing a thread view does not
stop that daemon.

OpenCode supports Send, conversation Steer, Queue, Stop, rename, admitted model
and effort changes, Tasks and context excerpts, native permission decisions,
and supported forms and questionnaires. It shows observed child sessions and
shell activity. Imported conversations require an explicit admitted model
selection before sending when no Sedes selection has been saved.

Stop interrupts current work and attempts exact pending-input withdrawal.
Unconfirmed withdrawal stays visible and can leave an input pending in
OpenCode. History recovery uses bounded native reads; a conversation beyond
those limits reports unavailable history without hiding Stop.

OpenCode also supports staged files, model-dependent image input, qualified
viewed images, explicit skills, and manual compact. Sedes-created root threads
can use Native Progressive tools through the bundled MCP bridge; owned roots
can also use CLI tools. Owned threads support scoped shell environment
variables, with limits on native child spawning because those variables are
not inherited by children. Initial MCP discovery may lag the first prompt.

OpenCode also runs on supported Linux SSH and outbound hosts. Forks, native
commands, managed terminals, and native image generation are unavailable. See the operator guide for approval provenance,
registration cleanup, and image proof limits.

See the [OpenCode operator guide](../operator/backends/opencode.md).

## Antigravity

Antigravity runs the installed Google CLI on the selected Linux or macOS
execution host, including persistent SSH and outbound hosts. Sedes reads
native conversation history when you view a thread. Sending starts or resumes
the provider session.

Threads support conversation Steer, Queue, Stop, model and reasoning
selection, native permissions and choice questions, and supported attachments.
The background work indicator can show native commands, timers, and subagents
that continue after the prompt finishes. When cancellation is uncertain, Sedes
shows that state and blocks further input until it can prove the Stop result.

Each connection can set [whether new threads skip tool permission prompts](../operator/backends/antigravity.md#tool-permissions).
To change the policy for one idle thread, use **Thread actions → Antigravity permissions**.

See the [Antigravity operator guide](../operator/backends/antigravity.md).

## Why a control can disappear

A feature may be absent or disabled because of:

- the selected backend or model;
- the target's installed policy;
- local versus SSH topology;
- provider runtime version or connection health;
- draft versus bound thread state;
- idle, active, disconnected, archived, or recovery state; or
- whether the action's exact history boundary is eligible.

Treat the current UI as capability-driven. If something expected is missing,
check [Troubleshooting](troubleshooting.md#an-action-or-setting-is-missing), then
the backend's operator guide.

Previous: [Tasks and automations](tasks-and-automations.md) · Next:
[Settings](settings.md)
