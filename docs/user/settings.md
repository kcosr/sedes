# Settings

Open **Settings** with the gear button in the sidebar footer. Some settings
follow the Sedes user through the server; many appearance and interaction
choices belong only to the current browser or packaged client.

## Move around Settings

Settings opens as a page in the main workspace. The thread you were viewing
stays loaded behind it, with its draft, uploads, scroll position, and terminal
sessions, and running work continues.

Pages are grouped. A page appears only where this client can use it; for
example, **Connection** exists only in the Electron app, and **Server** and
**Voice** only in the Android app.

| Group | Pages |
| --- | --- |
| Preferences | General, Appearance, Mobile, Terminal, Voice |
| Account | Prompts, Notifications |
| Execution | Environments, Backends, Projects, Agents |
| Access | Tool policies, Tool clients, Paired clients, Connection or Server |
| Support | Diagnostics |

**With the desktop sidebar showing**, the sidebar lists the Settings pages by
group in place of your threads. The thread list is kept as it was and returns
when you leave. The row at the top, **Back to chat**, returns to the thread you
were viewing; it reads **Back to workspace** when you did not come from a
thread. Opening `/settings` goes to the page you last viewed in this browser
tab, or to **General**; it opens that page's list, never an item or editor you
left open.

**On a phone, or with the desktop sidebar hidden**, `/settings` shows every
page in a grouped list with a one-line description, and the return control sits
at the top of the list. Each page has a **‹ Settings** link back to the list.
The menu button at the top left opens thread navigation on a phone; on desktop
it shows the sidebar again, which then lists the Settings pages.

Every page has its own address, such as `/settings/backends`, and browser or
Android Back and Forward walk the same path as the **‹** links. Page
navigation and the return destination are local to the current client session;
they do not change ownership or persistence of the settings below.

### Escape goes up one level

Press Escape to go up one level, the same way as the **‹** links:

- an editor returns to the item it edits, and an item returns to its list;
- a page returns to the Settings list on a phone or with the sidebar hidden;
- the Settings list, or any page while the sidebar lists Settings, returns to
  the workspace.

An open dialog, menu, picker, popover, or sheet takes Escape first and only
closes. In a text field, the first Escape only leaves the field (a search field
may also clear); press Escape again to go up. Holding the key down never
skips several levels. With unsaved edits, Sedes asks before discarding them, as
it does for the **‹** links and Back. On **Prompts** and **Tool clients**,
Escape closes an open editor before it leaves the page.

## Which settings follow you

| Kind | Examples | Where it applies |
| --- | --- | --- |
| User library or policy | Saved prompts, text highlights, Tool clients, OpenAI composer-skill visibility, notifications | Every client for the current Sedes user |
| Browser presentation | Theme, activity detail, environment colors, animations, history page size, seek on send, mobile history seek control, panel layout | This browser or packaged client |
| Thread setting | Model, effort, permissions, tool policy, Codex execution settings | One thread |
| Project catalog | Remembered directories, removal and restoration | Every client for the current Sedes user, in the server database |
| Execution configuration | Environments, targets, model policy, allowed roots, provider paths | Every client for the current Sedes user, in the server database |
| Installation bootstrap | Listener, state path, packaged-client origins | Server startup file managed by the operator |

## Environments, backends, and targets

**Environments** lists this machine, SSH hosts, and paired outbound hosts.
**Backends** lists the configured provider runtimes by environment. Both pages
show a list and the selected item. See
[Provider features](provider-features.md) for the supported backends.

### List and detail

When the Settings content area is at least 960 pixels wide, the list stays on
the left and the selected item opens beside it. On narrower windows and on
phones the page stacks: the list, then the selected item on its own with a
**‹ Environments** or **‹ Backends** link back. Returning to the list restores
its filters, its scroll position, and focus on the row you left.

Each item, editor, and add step has its own address, so a link opens it
directly and browser or Android Back walks back through it:

| Address | Opens |
| --- | --- |
| `/settings/environments/ID` | One environment |
| `/settings/environments/ID/edit` | Its editor |
| `/settings/environments/~new` | The **Add environment** chooser |
| `/settings/environments/~new/local`, `…/~new/ssh`, `…/~new/pair` | One kind of new environment |
| `/settings/environments/~pending/ID` | A host awaiting approval |
| `/settings/backends/ID`, `…/ID/edit`, `/settings/backends/~new` | A backend, its editor, a new backend |

Action addresses start with `~` so that they never collide with an item's ID;
an item can be named `new` or `pending` and still has its own address.

A link to a removed item, or to a host that was already accepted, denied, or
has expired, says the item is unavailable.

Each row shows an icon, the name, a summary (where an environment runs and how
many backends it has; a backend's provider and how many connections it has),
one status, and a **⋯** menu with **Edit**, **View activity**, and **Remove…**.
Search environments by name, host, or backend, and filter them by status.
Search backends by name, provider, environment, host, or connection name, and
filter them by environment, provider, and status. In a narrow list, **Filters**
opens these controls and shows how many are active. The **Needs attention**
status filter includes pending or unapplied configuration, runtime errors,
upgrades, unreachable hosts, and unknown operation outcomes. Hosts waiting for
approval are listed first, under **Awaiting approval**.

### An environment or backend

The header shows the name, its kind (**Local**, **SSH**, or **Paired**, or the
backend's provider with **Default** or **Disabled** where they apply), one
status, the action the current state calls for (such as **Retry connection**),
**Edit**, and a **⋯** menu with the other lifecycle commands. A destructive
command such as **Stop** comes last in that menu. Three tabs follow:

- **Overview** starts with a health summary: the runtime state, its last error,
  and the action to take, so an unreachable host is visible on the first tab.
  An environment then shows **Host**, **Workspace access**, and **Environment
  variables**. A backend shows **Provider and connection**, **Policy**,
  **Models**, and **Environment variables**. **Danger zone** comes last, with
  **Remove environment** or **Remove backend** and, for a paired host,
  **Revoke pairing** or **Reapprove pairing**. Each asks for confirmation.
- **Backends** (on an environment) lists the backends that run there, with
  **Add backend** for that environment. **Connections** (on a backend) lists
  its named connections and marks the **Default for new threads**.
- **Activity** shows the runtime state and **Technical details**: connection
  preference, configuration state, saved and applied revisions, active or
  unconfirmed resources, and for a remote host the sidecar version and upgrade
  state. Internal identifiers such as environment, backend, pairing, and
  installation IDs appear only here, each with a copy button. A remote
  environment also offers **Recovered operations** here.

### Edit and add

**Edit** opens the editor in the detail pane. A backend editor takes the full
width of the page. Links at the top jump to its sections: **General**,
**Access**, **Operations**, and **Variables** for an environment; **General**,
**Connection**, **Policy**, **Models**, **Connections**, and **Variables** for a
backend. Executable paths, home directories, and timeouts sit in a collapsed
**Advanced** group. Each connection and model rule can be collapsed. The bar at
the bottom shows whether there are unsaved changes and offers **Cancel** and
**Save environment** or **Save backend**; **Saved** appears there briefly after
a save. An error appears on the field that needs fixing; an error that belongs
to no single field is described in words above the form. Errors clear when you
move to another item. Runtime commands pause while an editor is open.

**Add environment** opens a chooser in the detail pane: **Local machine** (one
per account), **SSH host**, or **Pair a host**. Local and SSH open their form
in the same pane. **Pair a host** shows the pairing commands, a **Download
connector** link, and the hosts already waiting. A registered host appears
under **Awaiting approval**; select it, compare its registration code, set the
access under **Access to grant**, and choose **Accept host**, or choose
**Deny**. See [Outbound hosts](../operator/outbound-hosts.md).

**Add backend** opens a new backend form; from an environment's **Backends**
tab it starts in that environment. Choose the **Execution environment** before
the **Backend type**; types that environment cannot run are disabled. All named
connections for one backend share its environment, and existing environment
bindings remain fixed.

Above the backend list, **Defaults** holds two account-wide settings: **Default
connection for new threads**, whose choices read Environment / Backend /
Connection, and **Codex CLI research**, the local research tool on Sedes, which
is configured separately from environment backends. On a narrow page they fold
into one summary line; select it to change them, then choose **Save defaults**.
The research switch is off by default. Its optional **Codex home** must be an
absolute path; a supported Codex CLI must already be installed and
authenticated on the Sedes host. Research follows the same minimum version as
normal Codex threads. Existing Grok research selections are disabled
on upgrade; configure Codex to use research again. See
[Web search provider](../operator/configuration.md#web-search-provider).

Provider executables and authentication must already be installed for their
execution account. Pi's SDK and provider connection run on Sedes; a remote Pi
environment supplies workspace tools. Credential fields refer only to approved
host-scoped credentials; Settings never displays their values.

### Let an agent manage execution settings

Enable the specific **Execution** tools in the thread's tool policy to delegate
environment/backend management, default connections or runtime actions. They
start disabled. Read and rename are separate grants from configure, removal
and lifecycle control; configure/create also covers variables, credential
references and privilege settings. Detail-read tools expose configured literal
variable values, while secret references remain references.

Agent configuration edits preserve omitted fields and use the same revision
checks, validation and saved-versus-applied state as Settings. Another client or
agent's edit can therefore conflict with an open editor. An agent cannot stop
its own calling runtime or change its own thread's tool grant. Tool-policy
administration and other threads/templates' tool settings have separate grants;
see [delegating management](tool-policies.md#delegate-management-to-an-agent).

### Saving and runtime state

Configuration saves follow this Sedes user across clients and restarts. The
saved revision is the desired setting; the applied revision and status show
what the runtime has confirmed. Another client's edit can cause a conflict:
refresh and review before saving again. Leaving unsaved edits, by a link, Back,
Escape, or selecting another item, asks whether to discard them. Existing
thread identities cannot be redirected to a different host, provider home, or
native store by editing labels. Create a new target identity for different
execution authority.

Runtime state, configuration application, and host connection are reported
separately: an online host need not have a connected provider, and a disabled
backend can still own a running runtime. A row and a header show the one status
that needs the most attention; the item's **Overview** explains it. The **⋯**
menu stays in the same place and order, offering only the actions supported in
the current state.

On a connected SSH or paired host, you can add a supported backend or a named
connection while another thread is running. For example, after adding Claude
to a host running Codex, wait for its connection to become available, then
start a Claude thread. The Codex turn and any open terminals continue on the
same sidecar. You can also change workspace roots and allowed features this way.

**Overview** lists the result for each changed setting. Expand a setting to
see its saved and applied revisions. Settings confirmed by a sidecar also
show the last reported policy revision, digest, service incarnation and
controller epoch. **Awaiting host confirmation** means Sedes has saved the
change and is waiting for the host.
**Retry apply** requests another attempt. **Unsupported on this host** applies
to the named feature. A missing executable can also prevent its backend from
starting. Check the reported reason before retrying. Labels are visible
immediately. The next model picker read reflects saved model and reasoning-effort restrictions,
including on an already running backend. New thread defaults take effect on new threads,
and connection compression takes effect on the next attachment.

If Settings shows **Execution policy conflict**, Sedes has identified a sidecar
whose installed permissions conflict with the saved policy. New work is blocked.
Choose **Restart sidecar** to review affected work and install the saved policy
on a replacement. Choose **Stop** to leave the sidecar shut down.

An upgrade can disable older Antigravity backends that shared a local host when
Sedes cannot identify which one owned its native processes. **Retirement
unverified** marks a backend you can clear after inspecting that host. Open
**Confirm retirement**, check the named backend and host, and verify that every
native process previously owned by that backend has stopped. The action records
your verification for that backend only. Stop any remaining processes on the
host before confirming, and inspect each other candidate separately.

**Stop** remains available while a host is unreachable or requires recovery. It
records that the service must not start automatically; host shutdown and cleanup
remain unconfirmed until the host is reachable, so this does not advertise
**Confirmed stopped**. Filtering or navigating away retains in-progress commands
and their original outcome checks.

Environment **Disconnect** leaves admitted remote work running and prevents
automatic reconnection until you choose **Connect**. **Stop** persists an intent
to stop the managed service. **Restart sidecar** and **Upgrade and restart** show the
current interruption impact before acting. A live terminal, active turn,
unsettled result, or unknown state defers an automatic replacement; a shell at
its prompt is live. Until then the outdated sidecar keeps serving, the status
shows **Upgrade available**, and the replacement happens on its own once the
work settles. Only an incompatible sidecar needs an explicit upgrade. While a command
is still running, Sedes checks its outcome automatically and keeps other
actions paused; **Refresh status** checks immediately. An unavailable or
unknown response does not mean the service stopped. Backend **Disconnect** is
available only for a remote provider runtime. Local runtimes use the
impact-confirmed **Stop** or **Restart backend** controls.

These controls do not provide tenant or user administration. All requests use
the current server-derived account. Claude supports local and persistent remote
runtimes over SSH or outbound connections on Linux/macOS with Node.js 24.18+.
Native Windows Claude is unsupported. Previously disabled remote definitions
retain their historical associations; supported Linux/macOS definitions can be
explicitly enabled after checking the remote setup.
Grok requires a local environment. Settings rejects enabling a Grok backend or target on an SSH or paired host. Remote Cursor runtimes remain unsupported.

## Environment variables

Environment and backend editors include **Environment variables** with two uses:

- **Tools & commands** supplies defaults for new threads. Environment defaults
  also apply to new ordinary terminals; backend, Agent, and thread overrides do
  not change ordinary terminals.
- **Backend startup** supplies values when Sedes launches an owned backend
  process. The editor stays enabled while it runs. **Restart backend required**
  identifies the affected provider when its running process still uses earlier
  settings. Review the impact and choose **Restart backend** to use the change
  now, or let its next ordinary launch pick it up. The tab is disabled for external
  Codex processes and Pi's in-process SDK; inherited startup settings are not
  applied to those runtimes.

For tools and commands, precedence is **Environment → Backend → Agent →
Thread**. A later definition overrides an earlier one. Expand a variable to see
its sources. Choose **Reset to inherited** to remove a local override, **Unset
here** to remove a variable from the effective environment, or **Remove** to
remove a variable defined only at the current scope. An empty literal value
keeps the variable present with an empty value.

Add a **Literal value** or a secret reference. An **Environment reference**
names a variable on the execution host. A **Protected file** reference names an
absolute file path there. Secret values are resolved by the host and are never
returned to the editor. References remain visible so you can review which credential is
selected. Literal values are stored and displayed as text; use a secret
reference for credentials. Values are not shell expressions and are not
expanded with `${...}`.

Sedes-owned authority, provider identity, process-loader, and terminal-control
names cannot be edited. Unsupported variable delivery fails before work starts;
it does not silently run without the requested variables.

Existing threads retain their saved variable layers when defaults change.
Review a thread under **Thread actions → Environment variables…**, then use
**Fork with changes…** when a different configuration is needed. See
[Thread environment variables](conversations.md#thread-environment-variables).

## Projects

Open **Settings → Projects** (or `/settings/projects`) to manage projects and
their locations. Each project row shows its name and counts of locations,
Tasks, and Workpads, including for removed projects. Task and Workpad counts
cover items owned directly by the project, including completed Tasks and
archived Workpads; they exclude global and thread-owned items. Each location
underneath shows its environment, path, thread count, and whether it is
available. The list includes removed projects and locations, marked **Removed**,
and locations on unavailable environments. Search by project name, folder, path,
or environment, or use the searchable environment and status selectors. In a
narrow list, choose **Filters** to open these selectors. An inline note lists
project names that several active projects share, each with a **Merge** action.

Choose **Add project** to browse an existing directory or enter its absolute
path, then choose the project it belongs to: a new project or an existing one.
On mobile, Add project opens as a bottom sheet. The same action is available
beside **New thread** in every sidebar view and inside the New thread form, and
a project's **Add location…** action opens it for that project. Adding from the
form preserves your inputs and selects the location after it becomes
available. Allowed workspace roots are access grants configured separately in
the environment's editor, under **Workspace access**.

Each row's menu holds its actions. A project can be renamed, given another
location, merged into another project, removed, or restored; a location can be
moved to another or a new project, removed, or restored. Removal hides threads
from the working inventory and creation choices; files, history, drafts, and
saved application data remain intact. Removing a location keeps the project's
Tasks and Workpads; removing the project hides them too until you restore it.
The removal confirmation shows the project's Task and Workpad counts. When
removing its last active location, **Also remove project** shows those counts
so you can see the additional saved work that will be hidden.
Stop running or queued work, resolve uncertain operations, pause schedules, and
end terminals before removal; removing a project lists anything that still
blocks it. Restoration rechecks current directory access; unavailable hosts or
revoked roots may require attention first. Paused schedules stay paused. See
[Manage projects](organize-work.md#manage-projects) for what each action moves
or keeps.

## Tool policies

**Settings → Tool policies** manages named exact tool sets, the account default,
and their project/environment access rules. Environment and backend Overview
pages can select their own defaults without restarting providers. Agents and
New thread can override them; templates save the New thread selection. See
[Tool policy sets](tool-policies.md) for inheritance and snapshots.

## Agents

**Settings → Agents** (`/settings/agents`) manages saved Agents. **More →
Agents** in the sidebar footer opens the same page, and **Create an Agent** in
**New thread** opens its create form. Like Environments, the page shows the
list of Agents beside the selected Agent at wide sizes, and stacks the two with
a **‹ Agents** link on narrow ones. Each row shows the Agent's backend, name,
override count, and Sedes tool policy.

An Agent's editor is its detail: `/settings/agents/ID` opens it, and
`/settings/agents/~new` (**Create Agent**) starts a new one. Links at the top of
the editor jump to its sections, the bar at the bottom saves or cancels, and
**Danger zone** holds **Delete Agent**. The old `/agents` addresses now open
the workspace instead; update bookmarks to `/settings/agents`. See
[Manage saved Agents](organize-work.md#manage-saved-agents) for what an Agent
stores and how threads use it.

## Notifications

In **Settings → Notifications**, each event has independent **Script**, **Voice** and **Send to thread** controls. Script runs one server executable with the configured path, arguments and timeout. Voice chooses **Off**, **Speak**, or **Speak then listen** for Android and Electron. Turn on **Enable notifications** and save.

Choose one **Recipient thread** to handle the events you enable. For a summarizer, enable **Send to thread** on **Turn completed**, enable the summary tool on the recipient, and tell it how you want your replies summarized. It receives the turn’s user message and settled reply when available. You can also send failures, progress or other events for different work. Each progress or partial update can start another recipient turn. A busy recipient uses its own Steer or Queue preference.

When you enable **Send to thread**, **Main only** appears beside it. It limits
forwarding to ungrouped threads and each [group’s main thread](organize-work.md#create-and-use-groups).
It starts on for new notification settings. If you already saved notification
settings before upgrading, it starts off to preserve your existing routes.
For example, turn it on for **Turn completed** and **Turn progress** and off
for **Turn failed** to keep receiving failures from every member. Sedes
remembers your choice when you switch delivery off and back on. The filter
leaves the source event’s **Script** and **Voice** settings, agent callbacks
and manual **Notify** unchanged.

Sedes checks the saved main thread when the event arrives. Changing it affects
future events. An archived main stays main, and an ungrouped worker still
qualifies. The recipient never sends to itself. If it is also the group’s
main thread, no member of that group forwards a **Main only** event.

If the recipient also handles [worker requests](tool-policies.md#handle-requests-from-workers),
Sedes skips duplicate forwarding for blocking requests covered by the
coordinator’s notices. Script, Voice and notifications to other recipients
keep their own settings.

**Turn completed → Send to thread** also sends a new reply Claude writes after a background subagent it launched finishes successfully. Two separate parent replies can each reach the recipient, even with every client closed. Source **Script** and **Voice** still require a submitted turn. The recipient can publish a summary of either kind of reply.

Sedes must observe the subagent launch through the parent’s final reply. A server restart, a gap in the backend connection, or idle or pressure eviction can break that observation. Opening the thread later shows the reply without sending a notification. Use **Notify** on its footer to send it yourself.

All **Send to thread** switches and **Allow voice for the recipient’s reply** start off. Clearing the recipient turns off **Send to thread** for every event and preserves your **Main only** choices. **Default reply view** chooses **Full** or **Summary when available** across clients. Changing only the default view preserves notifications and speech already in progress. A published summary appears on the original turn. The **Summary published** event offers Script and Voice delivery. Enable its Voice action to hear automatic summaries. When the summarizer explicitly chooses the original reply, Summaries mode reads that reply and the footer keeps the Full view.

These settings follow the current Sedes user across clients and server restarts.

Fresh settings select no script events, leave **Partial** voice Off, speak the
other events, and choose **Speak then listen** for **Turn completed** and **Summary published**. Partial
has its own Script and Voice controls for answers delivered while the agent
continues working. Turn progress controls provisional updates separately.
Completion notifications include Final and Unclassified text by default; their
optional Partial and Provisional selections can repeat text already spoken
through the corresponding live notification. **Turn progress**, **Partial**, **Approval requested**,
**Input requested**, and **Nonblocking questions** offer only Off or Speak, so
they never open the microphone automatically. **Automation started** offers
Speak then listen, but it behaves as Speak: the notice targets the automation's
thread while its turn is running, and that turn finishing makes the target out
of date. See [Voice](#voice) and [Android voice](../operator/clients/voice.md)
for local audio modes, microphone settings, and target selection.

Available events are **Turn progress**, **Partial**, **Turn completed**, **Turn failed**,
**Turn interrupted**, **Snooze wake**, **Automation started**, **Automation
failed before starting**, **Approval requested**, **Input requested**, and
**Nonblocking questions**, and **Summary published**. Turn progress is a completed provisional update from
Codex, Pi, Claude, or OpenCode. Partial is a completed substantive answer from Codex while
the turn continues. Completion, failure, and interruption notifications
require an authoritative terminal outcome; a pause in output or a disconnected
backend does not count. Snooze wake means its deadline was reached. A completion
that wakes a snoozed thread produces the selected turn event, not an additional
wake notification. Manual wake does not emit a notification.
Automation started means the agent input was accepted after any pre-check;
becoming due, waiting in the queue, and a pre-check skipping a run do not count.
Automation failed before starting covers definitive failures before successful
acceptance. Approval requested covers new approval decisions and confirmation
dialogs. Input requested covers new blocking questions, choices, text input, and
editor requests, including Codex blocking questions. Nonblocking questions covers
questions an agent asks while it keeps working, such as Codex async questions;
the notification carries the question count, never the question text. These
three events fire when the backend accepts a new request, even without an open
browser; reconnecting or redisplaying the same pending dialog does not notify
again. Answering, approving, rejecting, or dismissing a request does not send a
notification or affect an already emitted hook.

Open **Quick settings** using the sliders in the navigation bar. Changes apply immediately.

- **Notifications → Enabled** pauses or resumes automatic script, voice and recipient-thread delivery across your clients. First turn on **Enable notifications** in the full settings. Resuming applies only to new events. A script already running can finish, and explicit recording remains available.
- **Send completed turns to thread** changes **Turn completed → Send to thread** for the configured recipient. **Main and ungrouped threads only** appears below the switch when that filter is set, even while delivery is off. Change the filter in **Settings → Notifications**.
- **Replies → Show summaries by default** switches the account’s **Default reply view** between **Full** and **Summary when available**. Threads set to **Use default** follow this setting. See [Reply view](conversations.md#notify-a-thread-or-read-a-turn-summary).
- On Android and Electron, **Voice → Enabled** turns voice off on this device or restores its last **Input**, **Speak**, or **Realtime** mode. The first enable uses **Speak**. Set up Input and Speak in **Settings → Voice**. In Realtime, use the waveform on the Voice bar for a GPT call or the handset for a default thread call.

**Send test notification** invokes the script using the fields currently in the
form, including unsaved edits. It works while disabled or silenced and displays
an immediate result. It does not save the form. Regular events have no delivery
history, read receipts, or automatic retries. Hooks are best effort: events may
be lost during shutdown or when script execution is at capacity, and script
failures never fail agent work.

For the JSON input contract and server-side execution behavior, see
[Notification scripts](../operator/configuration.md#notification-scripts).

## General

**Default thread** selects one conversation for this client, connection, and
signed-in identity. Set or clear it here, or choose **Make default thread** from
its sidebar menu. It appears as a compact row above **Pinned**, with activity and unread indicators but without
a duplicate row. The top bar shows a **Home** button before **Quick settings** when
a default is set. Tapping it opens the default thread and reveals Chat, even if
another panel was covering it. **Ctrl+Shift+H** on Windows/Linux or **⌘+Shift+H**
on macOS opens it and focuses the composer. Android voice uses the same default. Changing this
choice does not start recording or redirect an active interaction.

### Unread replies from helpers

By default, successful replies in threads that agents create or fork do
not add unread indicators or move threads into **Needs attention**. This
includes helpers outside groups and applies even if you message a helper
directly or move it to another group. Failures, interruptions, questions, approvals and reminders
still appear. Threads you create or fork yourself keep their usual indicators.

Turn on **Show unread replies from helpers** under **Workspace** to include
those replies on all your devices. Hiding them leaves them unread, so turning
the setting on reveals any you have yet to read. Voice and notification
settings are independent.

### Error recovery

**Automatically retry failed model requests** is on by default. After a
confirmed model failure, Sedes waits ten seconds and sends **Please continue
from where you left off.** as a new message through the normal Send path.
The original user message is not replayed. Sedes sends one automatic follow-up
per failure episode; successful completed model feedback during ordinary work,
including a tool-call response, restores the allowance. If the automatic
follow-up also fails, its intermediate model or tool progress does not trigger
another follow-up. The automatic turn must complete successfully, or new user
input must arrive, before the allowance is restored. Stop or a new user message cancels a pending
retry. Uncertain submission outcomes use recovery instead of automatic
resending. Messages with completion callbacks are excluded; their calling thread
controls any further work.

For Codex, a goal that was active for the failed turn is resumed instead of
receiving a Continue message. This also covers turns Codex starts on its own
while pursuing the goal. A paused, cleared, replaced, completed, or
usage/budget-limited goal is not resumed. Pausing the goal during the delay
cancels its recovery. A successfully completed goal turn restores the retry
allowance; intermediate progress and the Resume acknowledgement do not.

This account preference applies to all backends and execution servers on the
connected Sedes installation, across clients and restarts. Independent Sedes
installations keep separate account settings. Native harness retries remain
independent of this automatic follow-up.

### Click project and environment names to filter

This setting is off by default and saved on this client. Enable it to click or
tap an underlined project or environment name on a sidebar thread card to
filter the thread list without opening the thread. Keyboard users can focus a
name and press Enter or Space. Back clears active sidebar filters as usual.
Environment names, including Local, appear when there are multiple
environments; they are hidden when there is only one or the current scope
already identifies the environment.

### Activity detail

Choose **Detailed activity** to receive expandable reasoning and tool details,
or **Activity summaries** to receive bounded counts, status, elapsed time, and
explicit provider-supplied summaries. Changing modes reloads the browser's
conversation projection. Summary mode reduces what the server sends to this
browser; it does not change provider retention.

### Show OpenAI skills in composer

When available, this user-level preference shows OpenAI Templates, Sites, and
Visualize skills across Codex connections. It controls discovery in the
composer, not installation of arbitrary skills or their provider permissions.

### Right Option focuses composer

Enable this to use the physical right Option/Alt key to focus the composer
before dictation. It is off by default because right Alt enters AltGr
characters on some keyboard layouts.

### Earlier messages

Choose how many earlier turns are loaded per history page: 5, 10, 25, 50, or
100. A larger page reduces paging but transfers and renders more conversation
at once. Bookmarks can seek to a distant turn without requiring you to page
manually through every intervening window.

### Seek on send

When enabled, a newly sent message stays pinned near the top while its reply
streams, leaving a stable reading area below it. The reserved space remains
until you scroll the last message to the composer or send again.

## Diagnostics

Open **Settings → Diagnostics** for streaming, thread-loading, seek, and composer
input troubleshooting controls. **Seek on send** itself remains in General.

These diagnostic categories are focused troubleshooting
tools. Leave them off for normal use. When support asks for a reproduction,
clear the browser-local diagnostics buffer, enable only the relevant category,
reproduce once, then use **Copy log**. The buffer is bounded and intended to be
content-free, but review diagnostic material before sharing it.

On Android, enable **Startup and resume diagnostics** to investigate a delay
when opening Sedes or returning from another app. After a slow return, note
the time and use **Copy log**. It includes WebView, JavaScript and rendering
timings without screen images or messages. Android saves the last 20 launches and
resumes on this device, across app restarts and saved server connections.
Turning recording off keeps those timings. **Clear copy buffer** deletes them
along with the other diagnostic logs and leaves recording settings unchanged.

The bottom of this page shows **Version**: the Sedes build this client is
running, for example `Sedes 0.1.0`. When the connected server runs a different
build, the server's version is shown beside it. Include that line whenever you
report a problem.

Follow [Debug diagnostics](../developer/diagnostics.md) rather than enabling
every category indefinitely.

## Appearance

- **Theme** follows the system or forces Light or Dark.
- **Environment colors** visually distinguish configured execution
  environments. Choose a palette and tune tint intensity, fade, and coverage;
  individual environment assignments are derived rather than stored.
- **Animated chat background** adds a subtle point field behind conversations.
- **Smooth streaming** fades in response text and eases live-edge following.

The operating system's Reduce Motion preference disables the optional motion
effects even when their toggles are on.

### Chat formatting

**Text highlights** colors words and phrases in completed agent replies and
published summaries, including earlier conversations. To try it, choose
**Add rule**, pick a color and enter a comma-separated list such as
`blocked, needs attention`. Select **B** beside a color to make matches for
that rule bold. Bold starts off. **Save highlights** applies the rules across
your devices. You can turn off a rule or all highlights without deleting them.

- Matching ignores case and respects word boundaries. For example, `stage`
  does not match `staging`. Punctuation separates words.
- Use one `*` within a term to match up to 64 letters, numbers, underscores,
  or internal dots and hyphens. For example, `PAY-*` matches `PAY-482`.
- Move a rule up to give its color and bold setting priority where matches
  overlap. Within one rule, the first match wins, with the longest match
  preferred at the same position.
- You can save up to 20 rules with 100 terms in total, each up to 64 characters.
  A phrase must stay within one run of Markdown text. Short inline code and
  link labels can match. Code blocks, your messages, and tool output are
  excluded. Very long or densely matched replies may be highlighted only in part.

**Highlight questions in agent replies** shows questions in red with a dotted
underline. This switch starts off and applies only to this browser or packaged
client. Matching words keep their chosen colors inside a question. The red
dotted underline spans the whole question. Select any of its words or the
note button to quote the full question.

## Prompts

**Settings > Prompts** manages one ordered library of reusable prompt text.

1. Choose **Add prompt**.
2. Give it a short title and the exact text to insert.
3. Save, then reorder the library as desired.

Edit or delete prompts from the same page. Choose the **Refresh prompts**
button if another client has changed the library. Titles and text follow the Sedes user across clients;
there is no per-prompt desktop/mobile assignment.

Enable **Show Prompts** to make the library available from this client's
composer. Choose **Above composer** or **Composer toolbar** placement. Show and
placement are browser-local even though the library itself is server-side.

For picker behavior, see
[Use a saved prompt](conversations.md#use-a-saved-prompt).

## Mobile

The composer shows the same compact reasoning selector as desktop, such as
**High**, when the selected backend offers it. Model and other settings remain
available through **Thread actions**, which lists the thread's settings on
every device. When the composer's controls do not fit, the reasoning selector
steps aside until there is room again.

On phones, changing settings within **Thread actions**, including execution
mode, keeps the sheet open so you can make further selections. Use **Back**
to return from a settings submenu and close the sheet when you have finished.

**Refocus composer after sending** returns focus to the message field after
Send, Queue, or Steer in a mobile layout so the on-screen keyboard remains
available. Turn it off when you prefer the keyboard to dismiss. It does not
change desktop focus behavior.

**Show history seek control** displays the draggable history control beside a
conversation on mobile layouts. Turn it off to remove the control and its touch
target. Desktop history navigation is unchanged.

## Terminal

**Cursor blink** controls both regular terminals and the Codex TUI on this client.
It defaults off on Windows and on elsewhere. On Windows, leaving it off reduces
idle rendering; changing it does not reconnect sessions. Detection uses the browser
or Electron renderer's platform, not the backend server's OS. The choice is stored
locally in this browser or packaged client and is not server or thread policy.

Terminal settings apply to managed browser terminals, including eligible Codex
TUI sessions:

- **Confirm before ending active terminals** is enabled by default and applies
  only to this client. Clicking a terminal tab’s **X** offers **Cancel**,
  **Close tab** (leave it running), or **End terminal** (end it and remove its
  history). Persistent remote terminals require confirmed sidecar process
  cleanup too. Older transport-only records can show **Disconnect and remove**;
  that action confirms connection closure, not remote process cleanup. Turn
  confirmation off to act directly with
  **X**. Ended terminals are always removed without confirmation. Removal
  affects the terminal and its retained history across clients. Closing the
  panel or using Android Back only closes the views. The panel’s **+** menu
  also lets you remove terminals without opening their tabs.
- **Font size** controls terminal text size.
- **Scrollback** controls how many terminal lines, from 1,000 through 20,000,
  the current browser retains in memory.

Font size and scrollback do not change provider history or terminal process output. The
server independently retains up to 20,000 rows in its bounded restore
checkpoint. Increasing browser scrollback cannot recover rows erased by a
terminal `CSI 3 J` sequence or history removed by **End terminal** or **Remove
terminal**.

## Voice

On Android and Electron, **Settings → Voice** is available even when voice is Off.
It configures [voice](../operator/clients/voice.md) for the selected server
connection. Tap the caret on the voice bar to open the **Voice** sheet.
The shortcuts change with the audio mode. Hold a header icon to see its name.

- In **Input** or **Speak**, choose when to record and send, select the
  microphone and set the default thread. **Speak** adds playback controls.
  The repeat icon controls **Rearm after each send** for the current session.
- In **Realtime**, change the default thread, adjust call volume or choose
  **Audio routing** on Android. On Electron, **Microphone** selects the same
  input for calls and dictation.
- On Android the **Floating bar** icon shows or hides floating controls,
  including when voice is Off.

Select **All voice settings** to open this page. Expand a group to edit it
in any mode. **Realtime calls** holds device controls including **Show call
cost** and Android video settings. **New call defaults** applies to future
calls on every device on this server. Thread playback overrides are also shared.

Under **New call defaults**, choose **Call startup**. **Start quietly**
(default) starts immediately and asks GPT-Live to skip the greeting.
**Greet me** asks for a brief hello. **Wait for my voice** waits for speech
to wake GPT-Live and shows **Standby** and its saved delay. This group also
contains the call model and reasoning effort, voice and tone, and default
thread handoff and reply options.

While voice connects, the page shows **Connecting voice to this server…**. If
voice cannot connect, it shows the error and **Retry voice connection**; the app
also retries on its own and when it returns to the foreground. The rest of the
app does not wait for voice.

- **Audio mode** chooses Off, Input, Speak, or Realtime. Selecting Input or Speak
  enables voice; **Resume voice** restarts a stopped voice session. The status
  line below reports what voice still needs, such as microphone permission,
  speech configuration and a key, or the Sedes notification connection. When
  notifications are unavailable, explicit recording still works.
- **Realtime** uses GPT-Live. Use the waveform in the Voice bar to start a
  **GPT call** with web search. Set its model and reasoning effort
  under **New call defaults**. Use the handset to call your default thread. While
  connected, use the microphone button to mute or unmute and the red handset
  to hang up. Tap the dollar amount to see estimated GPT-Live cost,
  time connected and the active, video and standby rates. Muting alone keeps the
  active rate. The estimate excludes separate model and tool charges and
  disappears when you hang up.
  **Call voice** chooses the voice you hear on GPT and default thread calls.
  Marin is the default. You can change it during a call. The new voice starts
  with your next call and leaves the voice in **Speak** mode unchanged.
  **Conversational tone** sets the style of new calls to either destination.
  Choose **Direct** (default) for the original style, **Warm** for relaxed,
  friendly phrasing or **Upbeat** for a livelier delivery with occasional
  light humor. All three ask GPT-Live to keep replies brief.
  **Speech eagerness** controls how soon GPT-Live starts replying during a
  pause. Choose **Low** for more time to finish or **High** for earlier
  replies. **Medium** is the default. New calls to either destination use
  this setting across your Android and Electron devices on this server.
  A default-thread call follows the thread's saved Steer or Queue preference
  when it is busy. **Spoken replies** controls how it delivers its answers.
  **Speech sent to thread** defaults to **Latest utterance**. A pause longer
  than a second starts a new utterance even on **Low**. Select **All speech
  since last delegation** to include words before pauses and other new speech
  in the handoff. Both options use your transcribed words.
  Choose **Intelligent delegation** to have the selected GPT model write
  a request using the conversation and any shared camera view. For example,
  “Add a task to sort this” can become “Add a task to sort the cardboard box
  by the shelves.” The model can ask for clarification and can misinterpret
  a reference. OpenAI charges separately for that step. This choice applies
  to new default thread calls across your Android and Electron devices on this server.
  With **Wait for my voice**, **Standby** keeps the call connected and lets it wake on speech. Set
  **Standby after** to 5–60 seconds, or turn Standby off. The default is
  60 seconds. **Disconnect after inactivity** ends a call after the configured time without
  new transcription from you or GPT-Live. The default is five minutes, and the
  per-account setting applies to new calls on both clients.
  Realtime pauses regular dictation, automatic listening, and speech playback
  while selected. [GPT-Live setup](../operator/clients/voice.md#gpt-live-calls-on-android-and-electron)
- Drag a volume slider or tap the percentage to enter any whole number
  from 0 to 200. **Playback → Voice volume**, **Recording → Cue volume**
  and **Realtime calls → Call volume** are independent. The Voice sheet’s
  **Voice volume** slider adjusts the current mode. Changes to call volume
  apply immediately. At 0% the call continues and your mic keeps its mute state.
- Android's **Audio routing** starts on **Automatic**. To hear
  replies through a Bluetooth speaker, select it as Android's media output
  and choose **Media output + phone mic** under **Realtime calls**
  before calling. See [call routing and disconnections](../operator/clients/voice.md#gpt-live-calls-on-android-and-electron).
- **Video support** starts off on Android and applies to new Realtime calls
  on this device. Tap **Share camera** on the in-app or floating bar.
  Grant camera permission if prompted. That tap starts sending video to
  GPT-Live. You can start sharing even with **Wait for my voice** selected.
  GPT-Live still needs speech to wake. Mute leaves the camera on. Entering
  standby stops an existing share. Tap **Share camera** to start another.
  The estimate includes the extra 2¢ per minute while sharing.
  GPT-Live can answer simple questions about the current view even with
  **Answer casual questions in the call** off. The thread receives text only.
  From the first Share through hangup, sending a message requires
  recent speech without a detected reply. **All speech since last delegation**
  can still include earlier remarks. See [camera and delegation details](../operator/clients/voice.md#gpt-live-calls-on-android-and-electron).
- On supported Android devices, **Share camera** opens picture-in-picture
  over your current app. Tap the window to mute, stop sharing or expand.
  Expand to switch lenses. Use **Back** to return a live share to the
  floating window. Without picture-in-picture, **Back** closes the camera.
  Closing the camera keeps the voice call connected.
- **Keep sharing with screen off** starts off. Enable it before your next
  Android call to keep sharing when you lock the screen, including in
  picture-in-picture. Allow call notifications and wait for **Sharing camera**
  before locking. **Stop camera** in the call notification ends video only.
  Locking always closes a share that is still starting.
  Video charges continue while sharing with the screen off.
- In **Speak**, **Announce events** controls the event and thread description. **Read aloud** chooses **None**, **Messages**, or **Summaries**. Select Summaries and turn announcements off to hear the reply text selected by the summarizer. The device remembers these choices when you change audio modes. In **Input**, Auto-listen can open the mic after a turn finishes only if you keep that thread on screen until listening starts.
- [Hands-free](../operator/clients/voice.md#hands-free) listens again after
  each successful send. In **Input** or **Speak**, hold **Record** or open
  the Voice sheet and tap the repeat icon. Check the destination and tap
  **Start recording**, or choose a thread if prompted. While recording, hold **Send** or use the
  **Rearm after each send** switch in the sheet to turn it on or off without sending.
  If background noise triggers an empty transcript, Hands-free listens
  again every time. The usual timeout for silence still applies.
  On Android, turn on **Follow composer mode** to keep using the thread's
  Steer or Queue selection even with the screen off.
- The repeat icon marks the session, even during playback. The icon and bar
  are purple when the target chat is visible and red elsewhere. Wait for
  **Listening** to speak. On Android, **Speaking · Listening** means you can interrupt.
  If you let the reply finish, the mic can stay open for the same thread.
  Your words go to the thread shown in the bar. **Listen now** skips playback
  and starts the next recording. **Stop** ends the session.
- **Auto-send after silence** is on by default. Turn it off to start future
  recordings with **Keep listening** (∞). The ∞ button changes only the
  current recording. **Record after notifications** (called **Auto-listen** on
  the bar and notification) reopens the mic after eligible notifications.
  **Interrupt spoken replies** lets
  you talk over replies on Android in **Speak**. Hands-free leaves these
  settings unchanged.
- With this device in **Input** or **Speak** mode, open **Voice playback** in the thread’s header or sidebar menu. On mobile, the controls open in the same bottom sheet. Choose **Override for thread**, then set **Read aloud** and **Announce events**. For example, choose **Full replies** on your summarizer and leave announcements off. With your device in Speak mode, its regular answers play even with **Turn completed → Voice** off. Its notification-started replies still follow **Allow voice for the recipient’s reply**. Summaries it publishes use the source thread’s playback settings.
- **Use default** restores that thread to each device’s preferences.
  **Reset thread overrides…** in **Settings → Voice** does this for all your
  threads after confirmation, including [delegated threads](provider-features.md#delegate-work-to-another-thread)
  that started with playback off. Android and Electron share overrides.
  Each device retains its own audio mode and filters.

- **Speech provider** selects OpenAI or **Own speech server**.
  OpenAI connects directly to its hosted speech API. For local model setup, see
  [OpenAI-Compatible Speech Server](https://github.com/kcosr/openai-speech-server).
  Configure its endpoint, transcription and speech models, voice, and speed.
  Models and voices load automatically and stay cached between app launches.
  **Refresh** checks for server changes; **Custom…** accepts another ID.
  Credentials are entered in a native dialog and stored encrypted on this device
  for that provider and endpoint; they are separate from the Sedes pairing credential.
- **In-app voice bar** on Android and Electron controls the bar below the composer
  on this device. **When enabled** is the default. **Always** keeps a dimmed
  card when voice is off. You can use both bars together.
  **Hide when floating** hides the in-app bar while the floating bar or icon
  is on screen. **Hidden** hides the regular bar even without the icon.
  On Electron, a visible [pinned widget](../operator/clients/electron.md#desktop-activity)
  counts even when its voice controls are collapsed. Unpinning it or hiding it
  while using Sedes brings the in-app bar back in **Hide when floating**.
  Recovery and required actions stay accessible. Even with **Hidden**, the
  desktop bar returns during recording, playback and calls without floating controls.
  These choices leave voice mode and recording unchanged.
- The **Floating bar** icon in Voice or **Show floating bar** under
  **Settings → Voice → Bars & shortcuts** turns on
  [floating controls](../operator/clients/voice.md#android-floating-voice-bar)
  for this Android device. **Hide floating bar** turns them off until you
  show them again. Both leave your current recording or call running.
- **Hide floating bar in Sedes** is off by default. Turn it on to hide
  the floating controls only while Sedes is open. The icon returns to the
  same spot when you switch apps. This works with any in-app bar setting.
- **Tap floating icon to record** is off by default on Android. Turn it
  on to expand the bar and start recording with one tap when Input or
  Speak is idle and a thread is ready. This choice applies to this device.
  In Realtime a tap opens call controls. In Off it opens the mode menu.
- **Default thread** is shared with quick navigation. Choose it in
  **Settings → General**, **Settings → Voice**, the voice sheet, or the thread’s
  sidebar menu. All edit the same choice, saved on
  this client for the current connection and signed-in identity; other clients
  can choose a different default. On Android, voice uses it when no thread is
  visible or pinning is enabled. **Only play from default thread** filters automatic playback
  without changing the recording target.
- **Pin default thread** keeps the idle voice bar and new explicit
  recordings on the default thread, even while another thread is visible.
  If it is missing or unavailable, the record button asks you to choose a
  default. Pinning does not redirect a recording or playback already in progress.
- **Recording → Microphone** lists Android's inputs. Inputs that share a name add
  their type, such as Bluetooth or USB, and then a number.
- **Pending input recovery** lists spoken messages whose delivery is uncertain.
  Voice keeps checking them without resending. **Resume input** checks again
  and resends the same message only if Sedes never received it. **Discard**
  deletes the saved message from this device and stops checking; it cannot
  withdraw a message Sedes already received.

Up to three recent voice errors appear at the top of the page. **Clear errors**
hides them on this device until a newer error occurs.

## Server and connection

Android exposes **Server** settings for its saved direct connections. Under
**Add a connection**, enter a **Connection name** and the complete HTTP or HTTPS
**Sedes server URL**, choose **Add & connect**, then enter the server's pairing
code. Paths and embedded credentials are not accepted. **Saved connections**
marks the **Selected** one and offers **Connect** and **Remove…** for each.

Electron instead exposes **Connection** settings. The current connection is
shown there; choose **Switch connection** to leave the current server and open
the connection chooser. The chooser provides:

- **Local**, a built-in connection that runs only for this Electron application
  session;
- **Direct** asks for a complete HTTP or HTTPS server origin; and
- **SSH** asks only for a system OpenSSH host alias and the remote Sedes port.

Local uses private configuration and state beneath Electron's user-data
directory. It stops when Electron exits and is not a background service.
Opening the chooser does not stop it. Choosing Direct or SSH asks for
confirmation because active Local agents and terminals will end after the
replacement connects. A failed or cancelled candidate restores Local; a
successful switch stops Local before showing the replacement. Connections do
not share or migrate server state.

Electron tries the last connection that completed session validation on its next
launch. A failed attempt returns to the chooser instead of selecting another
server. User names, keys, agents, proxy jumps, and host verification for an SSH
profile come from the desktop account's existing OpenSSH configuration; Sedes
does not store them or prompt for passwords and passphrases. Provider
executables and authentication needed by Local remain separately installed for
the desktop account.

Plain HTTP is unencrypted. Use it only for an explicitly configured Sedes
server on a private network whose clients you trust. Prefer private HTTPS such
as Tailscale Serve whenever traffic leaves a same-device path, or use
Electron's managed SSH connection to a remote loopback server. See the
[Android](../operator/clients/android.md) or
[Electron](../operator/clients/electron.md) guide before connecting a packaged
client.

## Related controls outside Settings

Thread templates are managed from **New thread**. See
[Manage thread templates](organize-work.md#manage-thread-templates).

Per-thread Sedes tool policy is managed through **Thread actions > Agent
tools…**. See [Let an agent use Sedes tools](provider-features.md#let-an-agent-use-sedes-tools).

## Tool clients

**Settings > Tool clients** creates credentials for external users of the
generated `sedes` CLI. This is an advanced integration feature, not required
for ordinary browser use.

A Tool client has:

- a name;
- exact allowed tool IDs;
- a required default execution environment;
- an explicit set of allowed environments;
- optional default location and thread selections; and
- enabled, disabled, rotated, or revoked credential state.

A project's Tasks and Workpads are reachable when any environment that hosts
one of the project's active locations is allowed. Listing them together with
the Tasks of the project's threads needs every such environment, and a project
with no active location is not reachable. The default location's project is
the client's current project while that location is active.

Creation and rotation show the bearer token exactly once. Choose **Reveal
token** and copy the generated configuration before closing the dialog; Sedes
cannot show the value later. If a create or rotate response is lost, explicitly
rotate again or revoke it. Disable is reversible, rotation invalidates the
previous generation, and revoke is permanent.

The copy action warns before placing a durable token in plain-HTTP
configuration. A bearer token sent over HTTP can be read by anyone able to
observe that network. Prefer an HTTPS endpoint and grant the smallest tool and
environment set needed.

Previous: [Provider features](provider-features.md) · Next:
[Troubleshooting and recovery](troubleshooting.md)
