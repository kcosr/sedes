# Organize and reuse work

Sedes separates a thread's conversation state from how it appears in your
working inventory. You can reorganize threads without changing provider
history, and a running thread does not have to remain in the Active inventory
state.

## Choose a sidebar organization

Timeline is the default on clients without a saved sidebar view. Your saved
view choice stays in effect. **Add project** is always available beside **New
thread**, and you can also add a project while choosing one for a new thread.

Open **View options** and choose one layout:

| View | Best for |
| --- | --- |
| **Projects** | Browsing by project, with optional fork-family nesting |
| **Timeline** | Seeing recent activity and future snooze or automation deadlines |
| **State** | Separating attention, running, scheduled, idle, snoozed, parked, and settled work |
| **Flat list** | A compact working set without time or state headings |

Each view remembers its own sort. Timeline, State, and Flat list also remember
their own density and **Pinned only** choices. Visibility controls for
draft, snoozed, parked, and settled threads apply across views. Collapsed sections,
projects and fork families are saved locally on this client and restored
when you reopen the sidebar or reload the app. Explicitly collapsed projects
stay collapsed even when they contain the current thread.

In **View options**, turn on **Show thread detail cards** to see a thread's
details when you hover over its row or focus it with the keyboard. This option
is off by default and applies across Timeline, State, and Flat list on this
client. Stacks open their member lists on hover with either setting.

The sidebar hides disconnected threads and threads on offline hosts by default.
To include them, check **View options → Show → Disconnected threads**. Each
client remembers this choice across views. Connected threads return automatically
as their hosts come back online. This only affects the sidebar.

Select **Has open tasks** in **View options**, or the Tasks icon immediately
right of it, to show threads with open Tasks assigned directly to them. Both
controls share one saved setting across views; the toolbar toggle is blue
while active. Tasks assigned to a project or Global do not make threads match
this filter.

State puts each thread in the first group that applies: **Needs attention**,
**Running**, **Snoozed**, **Parked**, **Settled**, **Scheduled**, then **Idle**.
When you explicitly settle a quiet thread, a previous failure or unread completion
can still show on its row while the thread appears under Settled. A thread you
set aside can still have an enabled automation.

The blue completion indicator puts a thread in **Needs attention**. Opening
the thread acknowledges the completion and moves the thread to the first
group that still applies. By default, successful [helper replies](settings.md#unread-replies-from-helpers)
stay out of these indicators, group totals and desktop activity counts.

Large groups initially show a bounded recent set, with an expander for older
rows. An active search shows all matches, and the selected thread remains
visible.

The Projects view shows one group per project. When a project has more than
one location, each row is tagged with only what tells its location apart: a
remote environment when the project spans environments (Local is never named),
and the folder when the project has several folders on that environment and
the folder name differs from the project's. Cards in Timeline, State, and Flat
list name the project the same way, for example `sedes › sedes-context`.
Search matches project names as well as location paths and environment names.

## Thread activity indicators

Each thread row shows one leading activity indicator. Failures and requests
for your input or approval take priority. After those, the order is:

1. A blue spinner while the main turn is active.
2. A blue dot when a turn finished while you were away and you have not
   acknowledged its completion. The title keeps its slightly heavier weight.
3. A slower grey spinner while subagents are still working.
4. A solid grey dot while background commands or other background tasks remain.
5. The ordinary draft, schedule, inventory, or idle presentation.

Opening the thread acknowledges completion. If background work remains, its
indicator then appears. Hover the indicator for separate subagent and command
counts; the thread preview uses the same priority. Reduced-motion preferences
keep the subagent ring static. Background work alone does not emphasize the
title or change the thread's input controls.

Claude, OpenCode, and Antigravity supply background observations, with different
native evidence and coverage limits. Sedes hides
background indicators when their live state is unknown, the runtime is unloaded,
or the application is reconnecting; absence is not proof that external work
has stopped.

## Manage projects

A project groups the directories you work in, across your environments. Each
directory on one environment is a **location** of exactly one project, such as
the same repository checked out on this computer and on an SSH host, or several
related repositories on one host. A project's Tasks and Workpads are shared by
all of its locations, on every host. Open **Settings → Projects** to see every
project with its locations underneath. A project row shows its name, location
count, and, for an active project, how many Tasks belong to it; a location row
shows its environment, path, availability, and thread count. Removed projects
and locations stay listed with a **Removed** tag. Allowed workspace roots remain
separate: adding a location remembers a directory within existing access grants.

Filter by environment, status, or search text. The filters apply to
locations, and a project is shown when any of its locations matches, with only
the matching locations under it. A project without locations stays listed
unless you filter by environment.

**Add project** asks for a directory and the project it joins: a new project,
named after the folder and editable, or an existing project, listed with the
environments that host it ("sedes — on Local, aw-personal +1"). An existing
project is preselected only when exactly one project has the folder's name and
it has no location on the chosen environment, which is the same repository on
another host; otherwise a new project is the default. A project's **Add
location…** action opens the same dialog for that project. Adding a directory
that is already a location never duplicates it:

- an active location is selected in its project, and a removed one is restored
  into its project;
- when you chose a different existing project, **Move here** moves the
  location there instead, restoring it if it was removed; a removed location
  can also be restored in its own project with **Restore in**;
- a location of a removed project offers **Restore project** or **Add to
  another project**, which moves the location to the project you chose and
  restores it.

The same directory spelling on another environment is a separate location.

Use a project's menu to **Rename** it, to **Merge into** another project, or to
remove or restore it. Use a location's menu to **Move to project**, which can
also split it into a new project, or to remove or restore it. Moving a location
carries its threads, their Tasks and Workpads, and its other saved records with
it; the project's own Tasks and Workpads stay with the project. A merge moves
every location of the project, removed ones included, and the project's Tasks
and Workpads into the other project, then deletes the merged project; it can't
be undone. Running, queued, or uncertain work blocks moving and merging.

When several active projects share a name, an inline note above the list names them
with a **Merge** action, so separately added checkouts of the same work can be
combined.

**Remove location** hides one location and its threads, with their Tasks and
Workpads, from ordinary inventory and creation pickers; the project's own Tasks
and Workpads stay visible. Its directory, Git worktrees, provider history,
drafts, Tasks, and other saved records remain intact, and thread inventory
states are preserved. End live or interrupted terminals, resolve running,
queued, or uncertain work, and pause enabled schedules first. Removal stops new
work and conversation discovery for that location. When it is the project's last
active location, you can also remove the project in the same step. The **Also
remove project** checkbox shows how many project-owned Tasks and Workpads that
will hide, including completed Tasks and archived Workpads. These counts
exclude the thread-owned items hidden with the location itself.

**Remove project** removes every active location of the project at once and
hides the project's Tasks and Workpads until you restore it. If anything
blocks it, Sedes lists every blocker by location, such as running work,
enabled schedules, terminals, or busy agents, with the affected threads.
**Restore project** restores the project and lets you choose which removed
locations to restore with it; the locations its removal took on available
environments are preselected, and each one reports whether it was restored. A
location of a removed project is restored with its project, or by moving it to
another project and restoring it there.

Restoration rechecks current access to each directory; paused schedules remain
paused until explicitly enabled. Removal retains storage; it is not a permanent
data purge.

## Narrow the sidebar with Scope

The collapsible **Scope** controls filter in this order:

1. Environment
2. Target
3. Project
4. Group

Open a Scope dropdown and type to narrow its choices by name or context, such
as a project path, environment name, or target backend. Environment and backend
icons identify choices in the list and the selected value. Searching does not
change Scope until you choose an option. Use Up/Down to move through results,
Enter to select, or Escape to close without changing the selection. **All** and
**Ungrouped** choices remain available while searching.

Project Scope lists the projects with a location on the scoped environment, or
every project when neither an Environment nor a Target is selected. Selecting a
project includes all of its locations, including unavailable locations'
historical threads. Environment and Target narrow those results. A selected
project stays selected when you change environments; a combination where the
project has no location shows an empty result. Projects with the same name
are told apart by their environments or paths.

A project-name filter saved by an earlier version of Sedes becomes a project
filter once the sidebar has a current inventory, when exactly one project
matches the name; otherwise it is cleared.

With **Click project and environment names to filter** enabled in
**Settings → General**, project links on sidebar cards filter to that project.
Environment links narrow by the specific environment. Scope filters only the
sidebar; it doesn't change what Tasks, Files, or agent permissions reach.

Changing Environment clears an incompatible Target. Choose **Ungrouped** to see threads without a Group, or
**Clear** to reset the entire Scope and sidebar search without changing
visibility toggles.

Environment, Target, and Project Scope prefill **New thread**: the scoped
project is preselected, its locations are limited to the scoped environment or
target, and a scoped target is preselected. When the scoped project has no
location there, choose another project.
Group Scope only filters inventory; creating a thread while a Group
is selected does not assign that thread to the Group. Use the new thread's
context menu to add or move its Group membership.

Scope affects sidebar results, counts, shelves, and defaults in **New thread**,
and the list in **Archived**. It does not move or retarget the thread already
open in the workbench. An out-of-scope routed thread may remain open.

## Find imported provider conversations

After you open a project, Sedes discovers eligible native conversations that
the configured backend reports for that remembered directory. A discovered
conversation appears as a Sedes thread with its provider history; there is no
need to paste or replay its messages into a new thread.

Discovery is intentionally limited to remembered projects and configured
targets. If an expected conversation is absent, confirm the exact project,
execution environment, target, provider account/store, and current Scope. Sedes
does not scan unrelated directories or adopt a conversation from another
provider identity merely because its title or working path looks similar.

An imported thread may initially have no displayable history. It still retains
its native binding and can accept new work when the backend reports the thread
as available and its settings are admitted.

## Search the inventory

Sidebar search filters the currently selected working inventory. It combines
with Scope, inventory visibility, Pinned-only, and Has open tasks settings.
Search bypasses thread-group stacking so a matching child is never concealed
inside a stack.

Press Ctrl+Shift+F (Command+Shift+F on macOS) to focus sidebar search and
select its text, even from a terminal. It opens a collapsed sidebar, or the
navigation drawer on narrow screens, first. Ctrl+F (Command+F) still opens Find
in thread. Press Escape to leave sidebar search without clearing its text or
filter, and return to Ctrl+Shift+Up/Down sidebar navigation.

Use [Find in thread](conversations.md#find-text-in-a-thread) for text inside one
conversation; sidebar search and transcript search serve different purposes.

### Search all threads

Type in the sidebar's **Search threads** field to filter its list. Select
**Search all threads** below the field or press Enter to search with the same
text in the workbench.
Search matches thread titles, location and backend labels, and saved turn
summaries. It covers active, snoozed, parked, settled, and archived threads across your
projects, including forks outside the loaded sidebar. Use **Current scope** to
apply the sidebar's Scope, or narrow by project or state in the results.

Results are ordered by thread activity, newest first. Open a title to read
the thread, or choose a highlighted summary excerpt to go to its turn.
Archived threads open read-only. Back restores your query and filters and
refreshes the results. Use **Show more** to continue the search.

Press Escape to clear the search query and keep the filters. Press Escape again
with the field empty to return to the previous page. Leaving with Escape or
**Back** focuses the sidebar filter and selects its text. When the sidebar is
closed, focus goes to its navigation toggle.

## Switch between recent threads

Press **Command+Shift+P** on macOS or **Ctrl+Shift+P** to return to the previous
thread. Press it again to switch back. From a page outside a thread, the
shortcut opens the most recently viewed thread. Each client session remembers
its own pair of threads.

## Pin important threads

Pin or unpin a thread with its row action, context menu, or the pin toggle in
the chat header immediately left of Bookmarks. The header toggle is blue when
pinned. Pinning is independent of Active, Snoozed, Parked, Settled, and Archived state.

- Timeline, State, and Flat list extract matching pinned threads into a
  collapsible **Pinned** section, without duplicating them elsewhere.
- Projects keeps its workspace tree and shows the pin on the ordinary row.
- **Pinned only** limits the selected projection to pinned threads.
- A pin survives snooze, park, settle, wake, archive, and restore.

Pin state follows you across clients. The selected view, Pinned-only setting,
and whether the Pinned section is expanded are local browser preferences.

Grant `thread.set_pinned` to let an agent pin or unpin a thread. For example,
“pin this thread” targets the conversation where you ask. An agent can also
pin an archived thread while it stays archived.

## Create and use Groups

Each thread may belong to one persistent Group. From a thread's context menu,
you can:

- create a Group using the thread title as an editable starting name;
- move the thread into an existing Group; or
- remove it from its current Group.

**Move to group** opens a searchable list of your Groups with the current one
checked; on a phone it opens as a sheet. Type in **Search groups** to filter,
then select a Group with the pointer or the arrow keys and Enter to move the
thread there. When nothing matches, **Create group “name”** creates that Group
and moves the thread into it in one step. **Remove from group** takes the
thread out of its current Group, and **New group…** opens a small dialog that
asks only for the **Group name** (prefilled with your search) and creates the
Group with this thread in it. Typing a search never changes membership.

On desktop, drag an individual thread onto a Group stack or a grouped thread
to move it into that Group. Drop onto an ungrouped thread to open **New group**,
prefilled with the target thread's title; creating it groups both threads in
one operation. Dropping onto the same thread or Group leaves membership
unchanged. Project stacks do not accept grouping drops. Open a stack's roster
to drag an individual member; the stack face itself does not drag all members.
The context menu remains available for keyboard and touch interaction.

Select a Group in Scope to filter to it. From that Scope menu you can rename or
delete the selected Group. Deleting a populated Group requires confirmation
and leaves its threads ungrouped; it does not delete or archive them. Empty
Groups remain available until explicitly deleted.

The first thread added to an empty Group becomes its main thread. When you
drop one thread onto another to create a Group, the drop target becomes main.
When an agent starts a new Group for delegated work, the calling thread is main.
Choose **Make main in group** from another member's menu to change it across
your devices. This choice is independent of your default thread.

Membership and the main designation survive snooze, park, settle, and archive.
If the main thread leaves the Group or is deleted, the longest-standing
non-archived member becomes main. If only archived members remain, the
longest-standing one becomes main. An empty Group has no main thread.
Card rows show a Group quick filter. Compact rows show it only on stacks.

An agent with `thread_group.list` can look up your Groups by name, including
empty Groups. Grant `thread.set_group` to let it move a thread into an
existing Group or remove it, including while the thread is archived. Grant
`thread_group.create` separately to let it create a named Group with one
thread as its first member. To find the threads it can access in a Group, the
agent uses the Group filter on `thread.list`. With these assignment and creation
grants, `thread.create` can also [group delegated work automatically](provider-features.md#delegate-work-to-another-thread).

## Stack related rows

The independent **Stack** setting can be:

- **Off**;
- **Thread groups**, using persistent Group membership; or
- **Projects**, using each thread's existing project.

Stacking is presentation only. It creates no provider relationship and no new
server-side hierarchy. Single threads remain ordinary rows. The first visible
member in the current sort sets the stack's position. Project stacks also
open that member. Group stacks open the **Main** thread and list it first.
If the main thread is hidden, the first visible member temporarily takes
its place without changing the saved main thread.

The status icon on the stack belongs to the thread it opens. In Card and
Compact views, a small spinner beside the Group name counts other visible
threads with a running turn or background work. Each thread counts once.
The spinner is blue if any turn is running and slow gray for background
work alone. It disappears when the other threads are idle. Select the
spinner to see the members, or select the Group name to filter to the Group.

On desktop, hover opens the complete member roster. **View threads** in the stack
context menu provides the keyboard-accessible route. On mobile, open the stack
with a long press or context click to show one bottom sheet containing both the
visible member cards and the stack actions. Select a roster member to open that
thread.

Open the stack’s **More** menu (⋯) to change the state of its visible threads.
The menu shows an action when at least one member is in a matching state.

| Stack action | Threads it moves |
| --- | --- |
| **Park** | Active, Snoozed, and Settled threads move to Parked. Parking a Snoozed thread clears its reminder. |
| **Unpark** | Parked threads return to Active. |
| **Settle** | Active and Parked threads move to Settled. Snoozed threads keep their reminders. |
| **Unsettle** | Settled threads return to Active. |

For example, an all-Active stack offers **Park** and **Settle**. A stack with
Active, Parked, and Settled members offers all four actions. Choose one to see
which threads would change and how many would stay as they are. If an affected
thread still has work that prevents settling, the confirmation identifies it.

**Archive** has a separate stack button and a confirmation with Task choices.
An action on an individual roster member applies only to that thread.

The confirmed target is exactly the roster visible when confirmation begins,
after Scope, search, visibility, organization, and sorting have been applied.
It does not silently include hidden project or Group members, or fork
descendants outside that roster. If any target becomes stale or blocked, none
of the stack is changed. Archive retains isolated execution workspaces.
Restore remains a per-thread action in **Archived**; there is no bulk stack
restore because archived threads are not part of a visible working stack.

Selecting another member highlights the stack and preserves the saved main
thread. Exact Group Scope and active search bypass
thread-group stacking.

## Snooze work until later

Use **Snooze** when a thread should leave the immediate working set until a
specific future time. Depending on the selected view and visibility settings,
it appears in Snoozed or Upcoming.

Choose a local **Wake date and time**, or use **1 hour**, **Tomorrow**, or
**Next week**. You may add a reminder of up to 1,000 characters; it appears when
the thread wakes so the reason for the follow-up is not lost. To keep a thread
in view without a deadline, pin it; to keep a note about it, add a Task.

Snoozing leaves an active provider turn running. When a submission accepted
before the snooze completes successfully, the thread stays snoozed and its
reply is still marked unread. A submission accepted later can wake the thread
when it finishes. A failure, interruption, or the snooze deadline also wakes it.
A new approval or input request wakes the thread, including a follow-up question
from an agent that keeps working while it waits for your answer. The wake remains
visible until acknowledged. Pinning and Group membership remain intact. Resolve
any pending blocking input or approval before snoozing. Sedes also blocks
snoozing when a scheduled automation run has begun dispatching.

## Park quiet work

Use **Park** to set a thread aside. **Unpark** brings it back to Active.
If only background work remains after a turn finishes, the menu offers **Park**.

While a turn is running, the thread header and sidebar menu offer **Park when
done** and **Settle when done**. The thread stays Active, in place, with normal
voice playback. To quiet a thread immediately, use **Voice playback** in its menu.
The header and sidebar show your choice. Cancel it with **×** in the header or
**Cancel** in the thread menu, or choose the other action to replace it.
If the running thread is Snoozed, wake it first.

A Steer keeps the choice. A message queued for another turn, including a Steer
that falls back to Queue, cancels it. A new approval, input request or question,
a failure or an interruption also cancels it. If a message was already queued
or a question was already open, it must clear before the move. The header
explains why the thread stayed Active.

Sedes moves the thread after that turn finishes successfully. It can confirm
the outcome after reconnecting. The move keeps the final reply's unread status.
A successful turn can still report unfinished work in its reply. If the outcome
matters, ask the agent to check it before requesting the move.

- Timeline and Flat list place unpinned parked threads in a bottom **Parked**
  section.
- State has its own Parked group.
- A pinned parked thread remains in Pinned.
- Projects shows parked threads on its **Parked** shelf.

Parked is a manual label, not a claim about provider success. New manual or
automated input returns the thread to Active, so a parked thread with an
automation comes back when a run sends it a prompt or fails; see
[Park an automated thread](tasks-and-automations.md#park-an-automated-thread).
Park never pauses an automation; snooze the thread to skip runs. Open Tasks
remain unchanged and attached to their threads, without a task-handling prompt.
Stashes also remain attached, with a warning before parking.

Agents with the `thread.set_state` grant can make or cancel the same choice on
their own thread or another thread within their tool scope.
See [Sedes tools](provider-features.md#let-an-agent-use-sedes-tools).

## Settle finished work

Choose **Settle** when you consider the work finished and want to find the
conversation again, for example after merging a change. You can settle a quiet
Active or Parked thread. Choose **Park** to move it directly from Settled to
Parked, or **Unsettle** to return it to Active.

For a running thread, [**Settle when done**](#park-quiet-work) also checks for
unfinished work at the end of the turn. For example, if a background task or a
result you requested from another thread is still outstanding, the thread stays
Active and shows a reason. Finish that work before choosing **Settle** again.
A thread sending its own result back waits for delivery before it settles.

The collapsible **Settled** section shows the most recently settled threads
first. **View options** has separate visibility controls for Parked and Settled.
Reading a settled thread keeps it in place. Sending a follow-up brings it back
to Active. Its Tasks, stashed prompts, and enabled automations stay attached.
An automation that delivers another prompt into the same thread brings it
back to Active. A successful run in a fork can leave the source Settled.
A new request for your input or an automation failure also brings it back.

## Archive finished work

Archive removes a thread from the normal sidebar and blocks new delivery until
the thread is restored. Choose **Archive** from the thread's menu or row. Sedes
first checks the thread; when nothing needs a decision, it archives at once.
You can keep another chat open while you long-press the target thread to
archive it. Sedes connects in the background when needed and saves any
finished updates waiting on the backend. If the target still has running
work, the dialog explains what is blocking it.

When the thread has forks, open Tasks, stashed prompts, pending questions, or an
isolated workspace, **Archive this thread** opens so you can choose first.

Open **Archived** from the sidebar's **More** menu to find archived threads,
open them read-only, or restore them. The list follows the sidebar's Scope and
shares its search, so narrowing one narrows the other; the sidebar's Show
toggles and pinned-only do not apply. A line under the search box shows how
many archived threads match, the active Scope, and the search. Choose **Clear
scope** there to reset the shared Scope, which matters on phones where the
sidebar is hidden.

**View options** sorts by **Recently archived** (the default), **Last active**,
or **Title**, and groups by **Date**, **Project**, or **None**. Title order is
never grouped by date. Sedes remembers these choices on this device. Each row
shows the backend, the title on up to two lines, the project, a Target whose
name differs from its backend, the thread's worktree branch, and marks for an
unavailable project, environment, or Target. The age at the end of the row is
the time since archiving (or last activity when sorted that way); hover the row
for both dates. A fork shows the fork mark before its age; choose it to open
the fork point in the source thread. The page shows 100 threads at a time;
choose **Show more** for the next 100.

Choose the restore button at the end of a row to return the thread to Active;
right-click or long-press a row for the same **Restore to Active** and the
thread's other actions. A failed restore leaves the row in place with the
reason.

Archiving preserves the transcript, title, pin, Group membership, stashes, and
other durable thread state. A restored pinned thread returns pinned. Archive is
not deletion.

Fork families can have descendant Tasks and stashes. The archive preview lets
you choose the supported family scope and requires an explicit disposition for
open Tasks. **Complete all** completes the open Tasks in that selected scope
and leaves them attached to their owning threads. Read the preview instead of
assuming that archiving a parent also archives or completes its descendants.

An active automation run prevents archiving until that run leaves its unsafe
dispatch state.

## Understand row badges and counts

Rows can surface running or attention state, scheduled work, draft state,
stashes, bookmarks, pins, and open Tasks. A thread with an automation shows the
automation's glyph; a failed run, or one whose outcome is unknown, adds a
warning badge and puts the thread in State's **Needs attention**. See
[Automation states](tasks-and-automations.md#automation-states). Counts are
deliberately local:

- stash and bookmark counts belong to that thread;
- only open Tasks directly owned by a thread contribute to its Task count;
- project and global Tasks and Tasks owned by descendants are not rolled into
  a parent row.

## Manage saved Agents

Open **Settings → Agents** (`/settings/agents`), or **More → Agents** in the
sidebar footer, to create a reusable backend configuration and tool-policy selection,
including reusable environment-variable overrides. Choose **Create
Agent** for a new one, or select an Agent to edit it; **Delete Agent** is in
its **Danger zone**. **Create an Agent** in **New thread** opens the same form.
The **Project** and **Configure using** target under **Validate against** are
validation context, not fields stored in the Agent.

At thread creation, Sedes combines the chosen project, Agent, and compatible
target. It then copies the resolved settings into the new thread. Existing
threads do not change when you revise the Agent later. **Session stats** keeps
the captured Agent name and revision as origin information.

An Agent's tool-policy selection can inherit the backend default, disable
Sedes tools, or select a reusable named set. A New thread selection takes
precedence over the Agent. See [Tool policy sets](tool-policies.md).

The **Environment variables** section previews defaults from **Configure
using**. Only the Agent's own overrides and explicit unsets are saved; inherited
values are resolved again when creating a thread. Startup variables belong to
environment/backend Settings and are not Agent configuration.

## Manage thread templates

Thread templates are available from **New thread**. They require a saved Agent
and store project, target, execution-workspace choice, the Agent reference, and
thread-variable overrides, and a thread-level tool-policy selection.
They do not store the title.

After editing prefilled values, use the form's actions to update the current
template, save a new template, or reset. Deleting a template does not delete
its Agent or any threads. Deleting a referenced Agent, project, or target leaves
the template visible as **Needs attention** until repaired or deleted.

Previous: [Conversations and the composer](conversations.md) · Next:
[Files and context](files-and-context.md)
