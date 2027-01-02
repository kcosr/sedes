# Conversations and the composer

Ordinary chat replies and user messages retain their full text. Tool previews and
reasoning can still show an explicit truncation notice. A message that exceeds
the supported conversation size produces an error instead of displaying a
silently shortened reply. The complete serialized message limit is 16 MiB, and
the containing history page must also fit its limit.

This guide covers the full conversation workflow, from an empty draft through
running, queued, completed, and forked work.

## Speak to a thread on Android

After configuring [Android voice](../operator/clients/voice.md), use the
microphone on the voice card under the composer to send spoken text. The card
appears once voice is connected and set to Input or Speak. If voice cannot
connect, **Settings → Voice** shows the problem and a retry button; the rest of
the app keeps working. The microphone targets the thread shown on the card.
When the app is foreground on the recording's live Chat thread, voice sends
through the composer, even when it is empty. Speech comes before the existing
text body, separated by a blank line; attachments, skills, excerpts, Task
references, and thread references stay with the same message. You can paste
supplemental text or attach a file during recording without sending a second
turn. The text field need not have keyboard focus, and voice does not open the
keyboard. It can also make the first send to an empty thread.

After the composer accepts speech, it owns sending, clearing, and recovery.
There is no separate voice Send or Resume action for that message. If uploads
are pending or Send is currently blocked, speech stays in the draft with a
notice; finish uploading or resolve the restriction, then press **Send**.
Oversized combined input or a draft conflict leaves the draft unchanged and
keeps the speech available in voice recovery.

Background voice, another viewed thread, TUI, and historical Chat views use
native submission and preserve the unsent composer draft.

Add the [Sedes Voice widget](../operator/clients/voice.md#android-home-screen-widget)
to your Android home screen. Tap its Sedes icon to switch between **Off**,
**Input**, **Speak** and **Realtime**. Tap the thread name to choose a
target or the house to target your saved default.
Both leave the open conversation in place. Recordings started from the widget
send only speech, even if you open the matching Chat before sending.
In Realtime, call GPT or your default thread from the widget. During
the call you can mute, share the camera or hang up. Switching away from
Realtime ends the call.

Enable **Pin default thread** to use your default thread as the initial
recording target while browsing elsewhere. The row picker can override it for
one recording. If no initial target is available, Start asks you to choose one
without changing the saved default. An unavailable retained voice thread reports
an error and stays selected until you release it or choose another target.

The card's first line always names its thread, using its title or **Untitled
thread**: the thread being spoken or recorded to, or, when idle, the thread a
recording would use. An explicit choice takes priority. Otherwise, pinning uses
the default thread; without pinning, it keeps the retained voice thread before
using the visible thread, then the default when no thread is visible.
An unavailable visible destination or no available target makes the card ask you
to choose a thread.
The second line is the state, such as **Ready · Speak · Auto-listen on**,
**Speaking** with the notice kind and queued count, or **Listening**. If voice
needs to resume, the card offers **Resume**.

Voice retains its last active thread after playback completes or recording ends,
including recording **Cancel**. If B finishes speaking while you view A, the idle
card keeps B so **Start** can reply to B even with Auto-listen off. Playback
**Stop** releases that destination instead. The idle target icon, immediately left
of Start, releases B and returns to A; with no viewed thread, it returns to the
saved default or chooser. It is labelled **Target this thread** when the viewed
thread can accept a recording, and **Release voice target** otherwise.
Deliberately opening a different thread while idle selects it.
Resuming on the same thread preserves the voice destination. In-app, headset,
and notification recording use the same destination, and an ordinary idle viewed
destination stays selected when you background the app, including after releasing
the retained target. The target icon stays hidden when the retained target
matches the viewed thread or the card
follows an explicitly chosen thread. Releasing does
not record, send, navigate, or change the draft.
Off, a connection change, an ended voice session, or enabling pinning clears
retention. Turning pinning off during an interaction retains its current thread.

Tap the title and status area to open the voice target thread. With the Android
sidebar open, tapping that area or empty space on the voice bar shows the thread.
You can choose a voice target, record, and send while staying in the sidebar. The
chevron opens **Choose target thread**, a popup available with pinning on or off.
While idle, it chooses the next manual recording; while listening,
it changes the current recording target.
The choice leaves the viewed thread and saved default unchanged, and navigation
does not redirect it. The choice is consumed when a new manual recording
starts, and clears when voice is turned Off or the connection changes.
Headset and notification Start use that same choice, followed by the pinned
default, retained destination, visible thread, or saved default. Idle headset or notification **Next** releases
the retained destination. Automatic notification replies keep their own targets.
The popup lists your saved default first, the thread you’re viewing next if it
differs, and other available threads by most recent activity. On the project
line, a house marks the saved default and an eye marks the viewed thread.
The checkmark shows the voice destination. You can search by thread title,
project, workspace path, environment, execution target, or backend. The
keyboard stays closed until you tap the search field. **Default thread** in
the voice sheet or **Settings → Voice** edits the same shared choice as
**Settings → General** and the thread’s sidebar menu.
Once recognition finishes, its target and delivery policy stay fixed through
any connection recovery. The left status icon opens the **Voice** sheet. Choose the
audio mode, adjust recording or playback and select **All voice settings**
for additional controls, including **Threads & sending → Follow composer
mode**. **Only play from default thread** in Speak limits automatic playback
without changing where explicit recordings go.

**Auto-send after silence** starts on. Turn it off to start new manual and
automatic recordings with **Keep listening** (∞). The idle Start button
shows ∞ when Auto-send is off and a microphone when it is on. The ∞ button
during recording changes only the current message.

The compact voice bar keeps its title and status beside the controls. Playback
shows Next, Stop, Record, hiding Next when nothing is queued and Auto-listen
is off; recording shows Keep listening, Cancel, Send. While Listening on another
thread, **Target this thread** appears left of Keep listening and moves the
entire unsent recording to the available viewed thread without restarting
capture or changing queued replies. Send works with or without Keep listening.
Idle hides unavailable target and Stop actions,
while Record/Send stays at the right edge. On Android, the outline, icon,
and **Listening** or **Speaking** label turn blue when you’re viewing the
chat you’re recording into or hearing from. They turn red when you open the
sidebar, view another thread or panel, or hear a notice without a thread.
The color updates when the next reply starts playing or a recording changes
destination.

Spoken input queues while a thread is running. Enable **Follow composer's
selected mode** to use the client's Queue/Steer preference instead. When
supported, Steer addresses the current turn or conversation; if that target
is no longer available at admission, or other queued messages must deliver
first, the message queues. An unavailable thread produces an error rather than
redirecting the message elsewhere.

Speak mode reads selected notifications and may listen afterward. Its **Read aloud**
selector chooses None, Messages, or Summaries. **Announce events** independently adds the event and thread description. Input
mode keeps all automatic notification speech silent but can still listen after
an eligible completion. Automatic listening
requires both the event's **Speak then listen** setting and **Auto-listen**,
plus a current, idle target with no blocking input or unresolved admission. It
never types an answer into an approval or question form.

**Record** ends speech and starts a reply to the spoken thread, even with
Auto-listen off. During speech, **Next** skips both the speech and its follow-up
recording. While idle and showing a retained fallback, the target icon releases
that thread; headset and notification Next do the same.
Playback **Stop** in the app or notification cancels the interaction and clears
queued speech and pending agent-requested voice actions. It also releases the
retained destination, even if the queue is empty. The next recording honors an
explicit pending choice, then the pinned default, then the viewed thread or
normal default/chooser. Stop leaves voice enabled without starting recording,
navigating, changing the default or pinning, or stopping the agent. Headset
Play/Pause and Next preserve queued speech.
While voice is recording or recognizing, Stop becomes **Cancel**, which discards
the recording unsent and preserves queued playback. During **Keep listening**,
headset Play/Pause finishes transcription and sends the complete message. If the
transcript is empty, the recording ends normally without sending. During ordinary
recording, Play/Pause cancels and discards; headset Stop or on-screen **Cancel**
always discards unsent recording and preserves the voice destination.
Play/Pause cancels microphone preparation and ignores repeated presses once any
Send is finishing or sending. After cancellation
or an empty transcript, queued speech continues, or voice returns to idle if the
queue is empty. **Off** clears the voice queue. To keep a dimmed card
that can reopen the Voice sheet, choose **Settings → Voice → Bars & shortcuts
→ In-app voice bar → Always** on Android or Electron.

On Android 11 or later, choose **Show floating bar** in Voice or
**Settings → Voice** to use [voice over other apps](../operator/clients/voice.md#android-floating-voice-bar).
You can keep both bars visible. Turn on **Hide floating bar in Sedes** to
hide the floating icon until you switch apps. It returns to the same spot.
**Hide when floating** hides the in-app bar when floating controls are
visible. Tap the Sedes icon on the expanded bar to
change modes. **Collapse bar** leaves the icon on screen. **Hide bar**
hides both while voice keeps running. You can also hide both by holding
the icon still for two seconds and releasing.
A gold ring around the collapsed icon means a Realtime call is live.
Sending from the floating bar leaves the Chat draft and attachments in place.
Turning off **Quick settings → Notifications → Enabled** pauses
automatic voice, scripts and recipient-thread delivery, while explicit recording remains
available. The card shows the latest voice error until your next voice action
or the next interaction.

To hear a reply again, tap **Play response aloud**, the speaker after **Copy
response** in a finished turn's footer. It appears only while voice is set to
Input or Speak with speech configured. The reply joins the voice queue
behind anything already playing. With **Auto-listen** on, it can then record a
new message to that reply's thread when the thread currently accepts input. It reads the
response text that a spoken completion would. When the phases selected under
**Response text** hold no text, it reads the whole reply instead. That happens
when **Response text** selects no phases, or when the turn has text only in
unselected phases, such as Partial replies or Provisional commentary.
**Record**, **Next**, and **Stop** work as for any notice. See
[Replay a reply](../operator/clients/voice.md#replay-a-reply).

Messages accepted by the foreground composer use ordinary Chat recovery. For
native submission, if Sedes rejects a spoken message, voice reports that it was
not delivered. If voice cannot tell whether a message arrived, or Sedes asks it
to try again later because the thread is busy starting, changing, or being created, it keeps
the message under **Pending input recovery** in **Settings → Voice** and checks
again on its own without resending, while voice stays available for other
notices and recording. **Resume input** explicitly authorizes another attempt
with the same message identity, used only if Sedes never received it.
**Discard** deletes the saved message from this device; it cannot withdraw a
message Sedes already received.

A spoken first send to an empty thread counts as delivered once Sedes has
recorded it. If creating the conversation is then interrupted, use the thread's
recovery card, as for a typed first send; see
[First send is uncertain](troubleshooting.md#first-send-is-uncertain).

## Turn speed

Completed Pi SDK and native Pi turns can show a small **tok/s** value at the left of the turn
footer. It is the main agent's output tokens, including reasoning, divided by
the combined time spent on its model requests. Request startup and network
latency count; tool execution, approval waits, compaction, and gaps between
requests do not. This measures response throughput across the turn, so a long
tool call does not make the model appear slower.

The value appears only when every response was measured successfully. Failed,
stopped, and older unmeasured turns have no value. A response error also hides
the value when Pi retries or recovers from a context overflow successfully.

It works without enabling experimental usage accounting. Sedes keeps the most
recent 100 measured turns in memory while that Pi session remains loaded;
stopping or unloading the runtime, or restarting the server, discards them.
Refreshing the browser can retain them while the same session is loaded.
Both Pi SDK and native Pi support this measurement when their required timing
evidence is complete. Codex, Claude, Grok, OpenCode, and Antigravity do not.

## Account quota

The thin line at the bottom of the composer shows remaining included quota.
On a Claude thread set to use Fable, it shows the matching weekly Fable
allowance when available. Other Claude threads and Codex threads show the
lowest remaining percentage across the account-wide windows. For example,
with 35% left for Fable and 47% left across all models, a Fable thread shows
35% and a Sonnet thread shows 47%. Claude shows the bar once it can verify
that the thread uses the backend's subscription.

Antigravity shows the lower of the five-hour and weekly percentages for the
selected model. Gemini has its own allowance. Claude and GPT share an allowance.
Choosing another model updates the line immediately when a recent reading is
available. The Neon, Carbon, and Argon Orchestrator selections use the Gemini
quota line.

Hover, focus, click, or tap the line for all reported windows and their reset
times. Click to keep the card open and press Escape or click outside to close
it. A five-hour row appears only when the account reports one. See
[Antigravity account quota](../operator/backends/antigravity.md#account-quota),
[Claude account quota](../operator/backends/claude.md#account-quota), and
[Codex account quota](../operator/backends/codex.md#account-quota) for
refresh and availability details.

## Context and Session stats

The composer context meter and **Thread actions → Session stats** show the
provider's available context estimate and transcript counters without enabling
experimental usage accounting. Pi SDK, native Pi, Claude, OpenCode, and
Antigravity provide both when their live evidence is available; Codex provides
context, and Grok does not provide these statistics. Detached Antigravity history
provides transcript counters without inventing current context occupancy.

Claude reports estimated current occupancy against its effective auto-compaction
window. OpenCode reports the latest measured assistant request against that
model's context window, so new prompts and tool results may not appear until the
next measurement. OpenCode counters cover the full retained active branch,
including turns outside the loaded history page. Compaction or a model change
can lower the estimate or leave it unknown until fresh evidence arrives.

## View recorded usage

Recorded usage is **Experimental**. The views below require the server
operator's `SEDES_EXPERIMENTAL_USAGE=1` opt-in. When it is off, Session stats
still shows live context occupancy and transcript counters.

The **Turn usage and cost** icon appears below a finished turn when it has
recorded usage. Hover or focus previews the summary; click or tap pins it.
Click again, press Escape, tap outside, or use mobile Back to close. Failed and
interrupted turns keep their recorded usage, including while the backend is
disconnected. Running turns and turns without recorded usage have no icon.

The compact summary shows input and output tokens, nonzero cache or reasoning
counts, and cost/model information when available. **Cached input** and **Cache
write** are part of **Input**, and reasoning is part of output. Do not add every row together. An em
dash means unavailable, not zero. Cost estimates are not billing receipts;
missing cost is explicitly unavailable. Short status labels indicate partial
or restricted coverage.
**Main agent only** excludes subagent work; it does not by itself mean tokens are
missing from the displayed agent's usage. **Partial** indicates incomplete capture
or allocation within the reported scope.
Previously saved records and current Claude results can retain a conservative
partial classification. Session-wide capture gaps can also affect older turns.

**Thread actions → Session stats** separates durable **Recorded session usage**
from live context occupancy and transcript counters. Session usage can exceed the
sum of displayed turns because some work has no reliable turn attribution.
For Codex, the session table separates **Main agent**, **Subagents** (including
nested agents), and **Total**. Subagent work belongs to the session rather than
the turn that launched it; it can continue after that turn finishes. Claude's
session total already includes its SDK-reported subagent work, without a
separate subagent subtotal.
Small **Partial**, **Main agent only**, **Recorded intervals**, and **Needs
reconciliation** labels explain restricted coverage or unresolved evidence. Inherited turn
usage does not charge copied work to the child session. Grok currently reports
usage as unsupported.

Sedes records on the main server independently of an open browser. Open usage
views refresh periodically; closing them stops those reads. Previously recorded
values remain available offline from the provider, and a refresh failure retains
the last successful display. Older turns may have no recoverable accounting.
For totals across threads over time, open the [Usage page](usage.md).

## Create a thread

Choose **New thread** from the sidebar or landing page. On desktop the form
opens beside the sidebar; on mobile it opens as a bottom sheet.

1. Optionally choose a thread template.
2. Choose the project where the agent should work.
3. Choose its location: the environment and directory. A project with one
   available location selects it for you.
4. Choose a target on that location's environment when more than one is
   available.
5. Choose a saved Agent or **Custom**.
6. Review the model and other settings, enter a title, and create the thread.

Template, Project, Location, and Target dropdowns let you search the available
choices. Typing only filters the list; choose a result to apply it.
**Configure manually** stays available in the template dropdown while searching.
Use Up/Down and Enter to select, or Escape to close the list and keep the form.
A project whose locations are all unavailable is listed but cannot be chosen;
its entry says why.

The sidebar Scope prefills the form. A scoped project is preselected, and an
Environment or Target already selected in Scope limits the locations and
targets offered. When the scoped project has no location there, choose another
project.

The result is a durable draft. Sedes has not created a provider conversation
yet. You can navigate away, refresh, or restart Sedes without losing the
draft.

Agents and templates prefill this ordinary form without locking it. See
[Manage saved Agents](organize-work.md#manage-saved-agents) and
[Manage thread templates](organize-work.md#manage-thread-templates) for their
creation and reuse workflows.

### Thread environment variables

Before creating a thread, open **Environment variables** below the Agent
selection. Review inherited values, add thread-specific values, or explicitly
unset an inherited variable. **Use these values** accepts the draft; **Cancel**
leaves the previously accepted values unchanged. Sedes checks the preview's
configuration and Agent revisions at creation. If defaults changed, review the
refreshed values and create again.

After creation, **Thread actions → Environment variables…** shows the saved
snapshot and each variable's source. It is read-only, including while the thread
is still an unbound draft. Changes to an environment, backend, or saved Agent
do not rewrite that snapshot. Secret references are retained; their values are
resolved on the execution host when needed.

**Fork with changes…** opens an editable copy when the thread supports forking.
The fork keeps the source's captured environment, backend, and Agent layers and
uses the edited thread overrides. The source remains unchanged. Ordinary forks
retain the source snapshot. Backend startup settings are managed separately in
Settings and cannot be overridden per thread.

Codex's managed terminal is unavailable for threads with execution variable
overrides because that handoff cannot yet preserve their saved environment.
The regular chat and command tools continue to use the snapshot.

### Rename a thread

You can rename a thread while a turn is running. Select its title in the header,
or choose **Rename** from its sidebar menu. Enter the new title, then press
Enter or tap away to save.

If the save fails, choose **Edit again** in the dialog to return to your
proposed title. If Sedes cannot confirm the save, choose **Check rename
status**. You can also **Dismiss** the dialog and reopen **Rename** to check
the same request later.

Before the first send, the name is saved on the Sedes draft. For a bound
thread with native rename support, Sedes saves the title after the backend
accepts it. Antigravity keeps the name in Sedes.

To let an agent rename threads, enable **Rename thread** under **Threads** in
its Agent tools settings. For example, ask it to “Rename this thread to Release
checklist.” The agent can also rename another available, unarchived thread
within its project and environment permissions.

Claude threads use Claude’s suggested title until you rename them in Sedes.
Sedes then keeps that name through restarts and workspace refreshes, even
if you later rename the session in Claude Code. Use **Rename** in Sedes
to change it again. This also applies to names you set before the first message.
A fork has its own title. Rename the fork in Sedes to keep its name across refreshes.

### Create an empty thread with the same settings

From an existing thread, choose **New with same settings** in **Thread
actions** or in the thread's sidebar context menu. Sedes creates an independent
empty draft in the same project and target and copies the source thread's
eligible next-turn settings, agent-tool policy, and Reply view preference.

It does not copy the source title, draft, stashes, attachments, Task
references, pending input, automation, transcript, Goal, terminal, runtime, or
fork lineage. Use [Fork from a completed turn](#fork-from-a-completed-turn)
when you need history.

## Navigate messages

When you open a thread, its known title and project context appear while the
conversation loads. A loading message remains below the header until the backend
is ready. You can hide the Chat panel during loading; conversation actions
become available after the thread connects.

With focus in the chat or an empty composer, press **Command+Up/Down** or
**Ctrl+Up/Down** to jump to the previous or next loaded prompt relative to the
top of the chat viewport. Scrolling manually changes the starting point for
the next jump. Up from within a response returns to its prompt; pressing Up
again moves to the preceding prompt, and Up stops at the first loaded prompt.
Down from the last prompt continues to the latest output, like **Jump to
latest**.
These shortcuts preserve normal text navigation while editing a draft.

## First send

Review the model and execution settings, write the prompt, and choose **Send**.
The first send creates exactly one provider conversation and binds it to the
Sedes thread.

Sedes records the creation attempt before clearing the draft. If the connection
fails at an ambiguous moment, Sedes shows a recovery card instead of silently
creating a second conversation or sending the message twice. Follow that card;
do not manually duplicate an uncertain first send. See
[Troubleshooting and recovery](troubleshooting.md).

## Build a prompt

The composer can contain:

- text;
- one selected skill;
- exact context excerpts captured from chat, files, Markdown, or diffs;
- file or image attachments; and
- up to 16 structured Task references.

The whole composer is saved on the server after a short pause in typing and
when you close, reload, or leave the page or background the app. Saves run one
at a time, so edits made while an earlier save is still in progress are saved
after it finishes; closing or reloading the page at that moment can lose them.
A save that fails while offline retries automatically, promptly after the
thread reconnects. Chat text has one 256 KiB UTF-8
limit for draft save, Send, stash, and queue restoration, shared with voice
text. Text, context, notes, and materialized Task content must also fit that
same aggregate input budget. Attachment-file limits are separate and shown
in the attachment picker.

### Use a skill

Select **Choose skill** next to **Attach files** or in **Composer options**.
You can also type `/skill` by itself to search skills for the current project
and backend. The selected skill follows the draft
through stash, queue, retry, first send, or Steer. A skill may be sent without
additional text.

### Use a saved prompt

Saved prompts are reusable pieces of text managed under **Settings > Prompts**.
Turn on **Show Prompts** and choose where the picker opens. **Above composer**
puts the **Prompts** tab above the message box.
**Composer toolbar** adds an icon next to **Stash prompt** on desktop. On mobile,
the icon is next to **Choose skill**. Expand **Composer options** if the row is collapsed.

- Select a prompt row to append its text and immediately use the current
  delivery action: Send while idle, or the selected Steer/Queue action while a
  turn is active.
- Use the row's **Add to composer** icon to insert the text at the caret and
  keep editing.

The picker is searchable on desktop and mobile. Mobile search leaves the
keyboard closed until you tap it; an empty search keeps the saved order. If another client changes the prompt library while the
picker is open, use its refresh control or reopen it.

### Add a Task

Choose **Add to prompt** from a Task, or drag the Task onto the composer. It
appears as a compact pill above the message box: a live structured reference,
not copied textarea text. Renames and completion changes remain visible until
delivery. At acceptance, Sedes records an immutable Task snapshot for history.
Deleting the Task before acceptance blocks delivery without consuming the
draft. See [Tasks and automations](tasks-and-automations.md).

### Attach a file or capture context

Choose files, paste into the focused composer, or drop files onto it.
Selecting text in a completed chat message opens the quote editor. Choose
**Add** to stage the quote and any note or **Add & send** to send the draft.
Press **Ctrl+C** (**Cmd+C** on macOS) before the editor opens to copy the
highlighted text and skip the editor.
In a read-only file, rendered Markdown preview, or settled diff, select text
and choose **Add to message** or **Add note**. See
[Files and context](files-and-context.md#capture-an-exact-context-excerpt).

## Send, Steer, Queue, and Stop

When the composer has room, Skills and Codex Goal appear next to **Attach files**,
and Reply view and Steer/Queue follow the reasoning selector. In a narrower
composer, the **Composer options** chevron reveals these controls in a separate
row. The row starts collapsed, and the client remembers whether you expand it.
At narrow panel widths, **Thread actions** and the sidebar thread menu still
offer **Reply view**.

The main rail shows the model name and reasoning level. Colored bars show
Low through Maximum. When available, **Ultra** uses an orange network icon
and **Persistent** uses an indigo stopwatch.
As space runs out, it drops Tool access where it appears, followed by the
reasoning label, the Reasoning control, and the Model control. **Thread actions**
provides these settings at every width.
On touch layouts, the Model sheet opens for browsing. Tap **Search models**
to bring up the keyboard.

When you switch models, Sedes keeps your reasoning level if the new model
supports it and the backend policy allows it. For example, **Extra High**
stays selected even if the new model usually starts at **Low**.
If you chose **Default** or your level is unavailable, Sedes uses the new
model's allowed default. If the model offers levels without a usable default,
choose a level alongside the model name or in the required thinking selector.
Models without a reasoning control need no level. If Pi changes the model
but refuses the chosen level, choose a level in **Thinking** before sending.

The composer action changes with thread state and provider capability.

| Action | What it means |
| --- | --- |
| **Send** | Start the next turn when the thread is idle. |
| **Steer** | Send a course correction while a turn is running. |
| **Queue** | Save input to run at the next safe idle transition. |
| **Stop** | Ask the provider to interrupt the active turn and pause waiting work. |

Pi and Codex steer the exact turn that is running. Claude's Steer goes to the
conversation: Claude takes it at its next opportunity, usually when the tool
call it is running finishes, and it never interrupts work. If the turn is still
running, the message joins it at that point; otherwise it starts the next turn.
OpenCode v2 also steers the conversation at its next native opportunity. Its
input remains pending until exact native consumption is observed. Stop tries
to withdraw each unconsumed native input. Sedes checks the result in the background.
Antigravity also steers the conversation. Sedes waits for exact evidence
of consumption. Neither backend automatically repeats an uncertain write.
Grok has no Steer, so active-turn input waits in Queue.

During a turn, the selector shows only modes the current backend supports.
Temporarily unavailable modes appear disabled. If Steer is temporarily
unavailable, it stays selected and you can switch to Queue when available.
For a backend without Steer, active-turn input uses Queue and the thread
keeps its saved preference.

Use the Steer/Queue selector while idle or during a turn. Choosing a mode saves
the preference on the server for this thread
without submitting the draft. Other clients, incoming thread notifications,
and ordinary agent sends use the same preference. It defaults to **Steer**.
While a turn accepts
follow-up input, the send arrow uses the selected mode.
During a run, the send arrow appears once you add draft content such as text,
attachments, or references. **Stop** stays at the right edge.
When Send is available during a retry delay, the arrow starts a new turn and
the selector sets the preference for later follow-ups. The adjacent **Stop**
button interrupts the active turn.

Sedes checks the current server state when it admits an action. If a turn
finishes between clicking and admission, an ordinary delivery intent becomes
Send. A Steer whose exact target has just ended becomes queued work only when
Sedes can prove the provider never accepted it; it is never redirected into a
different active turn. A Steer the provider accepted but never used comes back
to you as not sent, as described under [Stop a turn](#stop-a-turn).

### What happens to the composer

Send, Steer, and Queue transfer the captured content out of the composer
immediately. You can switch threads while Sedes saves and sends the message.
Typed and dictated messages keep their original destination. New typing after
the clear is a new draft.

- An idle Send that can start immediately appears as a normal user message
  while provider history catches up. The activity bar above the composer
  starts at once. If the message has to wait for another delivery, it stays
  in the pending list until it can start.
- Steer and Queue appear as pending-input rows above the composer.
- If a clean failure proves the input was not delivered, Sedes restores or
  reconciles it instead of leaving a failed chat bubble.
- If acceptance is uncertain, the contribution remains visibly unconfirmed
  and is not copied back into the composer where it could be sent twice.

The immediate Send bubble is only a responsive local presentation until the
matching provider history arrives. During that interval it is not searchable,
bookmarkable, forkable, or eligible for context capture.

A voice submission that can start immediately in an idle thread also appears
as a normal chat message. Voice honors **Seek on send** on the device where you
spoke. [Native submissions outside the composer](#speak-to-a-thread-on-android)
leave any typed draft intact. Routine sending labels stay hidden for both typed and
spoken messages. Local voice supplies the complete recognized text for the first
submitted bubble, without truncation or a preview label. On another device, an
ordinary send first occupies a loading placeholder in the conversation, then
shows its complete content. It does not briefly appear as a queued message.
If the content cannot be loaded, retry loading it from that placeholder; this
does not send the message again. The provider's matching transcript message
replaces that presentation without creating a duplicate.
Voice input admitted as Queue or Steer still uses the pending-input rows, as do
failed or uncertain deliveries that need attention.

### Work with queued input

To save work for later while an agent is running, select **Queue** and send
the follow-up. You can then select **Steer** and send a correction. The
follow-up stays queued. You do not need to move it back into the composer.
The pending list groups Steers above next-turn work and keeps each group in
the order it arrived. Continuing to steer can delay queued work.

When Sedes can deliver the first waiting message, it includes the consecutive
compatible messages already waiting behind it. For example, queue “Fix the
sidebar”, “Keep the colors” and “Check mobile” from the same client. When the
turn ends normally, the provider gets one message containing all three
instructions in order. Chat shows three separate messages. If a follow-up
depends on an answer, wait for that answer before sending it.

Messages from the same client can include selected thread references and
travel together with agent results. Each reference stays clickable in its
original message. The provider sees a blank line between your messages and a divider
around each report, which keeps its original label. Each report opens
separately in chat. Sedes sends whatever is ready, so an agent finishing a
moment later can still send a separate Steer.

A file, image, skill, slash command, Task, excerpt,
GPT-Live request or ordinary message from another agent keeps its own
delivery. Sedes stops at the first incompatible message or before exceeding
16 selected thread references or 256 KiB of text, including separators.
Messages you can restore together must also fit in one draft. The rest
follows in order.

Results from another agent and answers to nonblocking questions also try to
steer a running turn, even when the preference is **Queue**. They take their
place after earlier Steers. Ordinary incoming messages and notifications use
the receiving thread's preference. Scheduled runs stay in Queue. If a result
arrives while the caller is idle or cannot steer, it follows any waiting work.

You can delete your own waiting message or restore it to an empty composer.
Once delivery is dispatching or uncertain, Sedes cannot safely retract it.
For a failed message of yours, **Restore** returns its text to an empty
composer without sending. **Dismiss** removes the entry.

If an agent result fails before delivery, it stays visible and later work can
proceed. **Retry** adds the report to the end of the queue under the original
agent's name and leaves your draft alone. **Dismiss** removes the report.
You can delete a waiting group that contains your text and reports. This
removes the whole group. If delivery fails, **Inspect messages** shows
each message in full, even if Sedes cannot confirm delivery.

When a failed delivery contains both your text and reports, it keeps the
same protections as your own input. **Retry** sends the group together
with the original names. You can also dismiss it. **Restore** is available
only for your own messages, so reports cannot end up attributed to you.
A result withdrawn by **Stop** still holds up later work until you decide.
Retry is unavailable when delivery is uncertain.

Queued input uses the same 256 KiB UTF-8 text limit as the composer. **Copy full
text** preserves the complete text, including failed or not-sent input, without
changing the queued entry or current composer. Copy it before dismissing the
entry if you want to keep it.

You can also convert the first queued message to **Steer** without changing
the current draft if it is yours, the turn accepts Steer, and no other Steer
is outstanding. This uses the existing slot even if the queue is full.

### Send more than one Steer

You can steer a running turn several times without waiting. Each Steer gets
its own card in the pending-input strip, in the order you sent them, and the
composer stays available for another Steer or Queue.

Sedes sends compatible waiting Steers for the same target in one request.
It sends a lone Steer as soon as possible, without waiting for more. A
later correction can reach the same turn separately while the provider is
still working. **Steering** means the input is waiting for confirmation.

If a Steer hits a temporary problem before delivery, Sedes keeps its place
and tries again. A new Steer wakes the first one so they can continue in
order. Reconnection and temporary capacity problems for agent results use
increasing delays up to a minute. Most other temporary delivery failures get
up to five retries. If they run out, or the turn ends while a Steer waits
to retry, the unsent message returns to Queue in its original position.
Manually promoting a Queue item does not start these retries.

If Sedes loses the reply to a Steer, the message stays above the composer
while Sedes checks delivery. You don't need to do anything. After 30 seconds,
**Codex may receive one more copy** if Sedes can verify that the same turn is
running and the request timed out without an acknowledgment. Both copies
could run. Sedes never repeats a Steer that the provider has acknowledged
or a Steer you stopped.

If Sedes still cannot confirm delivery after a minute, or the provider loses
track of the message, you may see **Delivery not confirmed**. Later messages
can proceed. You can dismiss the note or copy your message. Check the
conversation before repeating an instruction that could have side effects.

When the turn finishes normally, Sedes checks again. If Codex never
acknowledged the message and proves it used no copy, Sedes puts the message
in Queue once. This also works after a disconnect or a Sedes restart.
You can restore or delete your waiting message as usual.

On Antigravity, **Steering** can last through a long tool call or the remainder
of the turn. The message appears when Antigravity uses it, which can be in the
next turn. You can keep queuing messages, answer a permission request, or use
**Stop** while you wait.

On Claude, the message appears as soon as Claude takes it, at that point in
the running turn rather than after Claude's final answer, and it stays there
after a reload.

If the turn ends while Steers are still waiting, **Send** is available again.
Your new message waits behind those Steers and any earlier queued work.
On Claude and OpenCode a Steer can start the next turn itself. A correction
that loses its exact turn before reaching the provider returns to its
original place in the queue.

### Stop a turn

**Stop** requests the backend's supported interrupt. Stopping does not erase
work already persisted by the provider, and it does not imply that every
external side effect was rolled back. If the outcome cannot be confirmed, use
the displayed recovery action rather than repeating Stop.

If messages are waiting, they stay above the composer with a **Paused**
indicator. Once the turn settles, press **Send** with the composer empty
to resume delivery. Or type another message and press **Send** to add it
at the end. One press resumes the whole queue, including any later batches.
The pause also applies on other devices and survives a restart. If the
provider starts a turn on its own during the pause, **Send** adds your
draft to the queue. You can resume once that turn ends. With no waiting
work, Send behaves as usual.

Check any inputs that need attention before resuming.

- Queued entries keep their order. A Steer that Sedes has yet to send also
  stays in the pending list.
- A Steer the provider withdrew shows **Not sent**. Send leaves it alone.
  Restore your own messages as one editable draft, retry a group containing
  reports, or dismiss it. A group with a correction from you holds all
  queued work until you decide. A withdrawn report holds its position
  and later work.
- If Sedes cannot confirm whether a Steer arrived, it checks automatically.
  OpenCode may still use the input if withdrawal fails or takes too long.
  An uncertain Stop request itself still requires recovery.
- A Steer the provider already used stays with the stopped turn.

A restart preserves the original Steer and any second attempt. Sedes
checks both before deciding whether the provider used the message.

| Backend | How Stop handles a Steer the provider has not used |
| --- | --- |
| Claude | Stop asks Claude to withdraw it before interrupting. Claude's own queued work, such as a finished background task's notification, can still start a turn afterwards. |
| Pi SDK | Stop clears Pi's steering queue before interrupting; each unused input needs its own lost-input evidence. |
| Pi | Managed Stop clears the native queue and aborts; signed per-input evidence identifies withdrawn Steers. |
| Codex | Codex discards it when it interrupts the turn. Sedes reports it not sent once the stopped turn's history is final without it. |
| Grok | Grok has no Steer; active-turn input waits in Queue. |
| OpenCode v2 | Stop interrupts the session, then requests withdrawal of each exact Sedes-owned pending input within the same deadline. Only proven withdrawal marks it not sent. Failed or uncertain cleanup stays unconfirmed and may leave native work pending. |
| Antigravity | Stop requests native cancellation. Only settled prompt callbacks plus fresh native evidence that work drained prove an unconsumed input cancelled. Unproven cleanup remains unconfirmed. |

Antigravity can retain an unresolved queued Steer after a permission rejection.
An explicit Stop may be needed to settle its cancellation; Force Reset does not
prove that the provider withdrew it. See [Antigravity
lifecycle](../operator/backends/antigravity.md#sessions-and-lifecycle).

### Mobile composer focus

On mobile, Sedes normally returns focus to the composer after Send, Steer, or
Queue so the keyboard remains open. Disable **Settings > Mobile > Refocus
composer after sending** if you prefer focus to leave the field. This choice is
local to that browser or packaged client.

### Enter and line breaks

With a fine-pointer desktop layout, Enter uses the selected Send, Steer, or
Queue action and Shift+Enter inserts a line break. While choosing a composer
command, Enter or Tab selects the highlighted command instead. Input-method
composition is allowed to finish without sending.

On a touch-oriented layout, Enter inserts a line break so the on-screen
keyboard remains useful for multiline prompts. Use the visible composer action
button to Send, Steer, or Queue.

## Put a draft aside with stashes

A stash saves the current composer for this thread and clears the composer for
a different idea.

1. Add the text, skill, context, attachments, and Task references you want to
   save.
2. Choose **Stash prompt**, or press Control/Command+S.
3. Continue working with the now-empty composer.

When stashes exist, the same button opens **Stashed prompts**. Choose a row to
restore it, use **Stash current** to save another draft, or use the delete
control to permanently remove one. Restoring appends stashed text after any
current text and safely merges the structured content; it does not silently
overwrite newer draft work from another client.

Stashes belong to one thread, survive restart, and remain attached when the
thread is parked or archived. The sidebar shows a stash count. Each thread
can hold up to 50 stashes and 8 MiB of serialized stash content. Reaching either
limit refuses a new stash and preserves the current draft; delete an older stash
before trying again.

## Read agent activity

Agents with the Pages tools enabled can publish interactive HTML previews in
chat. Each changed publication adds a new saved revision. Previews load as
they approach view. Use the hand icon or a stationary tap to interact with
inline HTML, and the checkmark to return to scrolling chat. **Open in Pages**
opens that saved revision in the Pages panel, which accepts input immediately
and provides revision, refresh, zoom, and download controls. See
[HTML previews](html-previews.md) for editing, sizing, images, and the optional
screenshot tool.

Consecutive reasoning and tool work is grouped into an **Activity** row so
commands, file operations, searches, and tool calls do not overwhelm the
transcript.

Choose the browser's activity mode under **Settings > General**:

- **Detailed activity** lets you expand normalized reasoning and operations,
  including available command output, file previews, diffs, arguments, and
  results.
- **Activity summaries** sends the browser only compact descriptors and
  provider-supplied reasoning summaries. Open an Activity row and choose
  **Enable details** when you need the full projection.

Tool headers let you scroll filenames and previews horizontally with a touchpad or touch swipe. Command headers show the first line, limited to 512 characters. Scroll or drag
the preview horizontally, or focus the header and use the Left/Right arrow keys.
An ellipsis marks omitted text; expanding the command shows its full retained
input and available output.

Summary mode is a browser-delivery preference, not a provider-retention
setting. It does not remove details from provider history or from Sedes's
server-side execution path. Sedes never invents a summary from hidden raw
reasoning.

During an active Codex turn, a recent provider-supplied reasoning summary may
briefly appear above the composer. Select it to see the complete summary.
Approval and question panels take precedence over that status area.

Claude can start a turn on its own, for example when a background task
finishes. The thread then shows as running and **Stop** is available, even
though you sent nothing.

Claude also shows **Waiting for subagent** or **Background command running**
above the composer while its main response may already be finished. Multiple
jobs show counts. You can send a normal message once the main response ends;
the indicator does not turn that message into Queue or Steer. Reconnecting
shows that background status is being checked instead of claiming the work
finished. Subagent launches and observed completion, failure, or stop appear
as separate blue activity rows in the transcript, without child conversations.
This indicator does not provide individual task stop controls.

OpenCode and Antigravity also publish observed background work. OpenCode
reports observed child sessions and session-attributed commands; it cannot
prove a complete background inventory. Antigravity tracks native commands,
subagents, timers, and continuations separately from foreground readiness.
A finished response alone does not mean that this work has stopped. See
[OpenCode lifecycle](../operator/backends/opencode.md) and
[Antigravity lifecycle](../operator/backends/antigravity.md#sessions-and-lifecycle).

The sidebar and thread preview also show live background work: a slow grey
spinner for subagents, or a solid grey dot when only commands or other tasks
remain. An active main turn's blue spinner takes priority, followed by the blue
unacknowledged-completion dot. Opening the thread acknowledges completion and
reveals any remaining background indicator. Hover for counts by kind. Uncertain
or disconnected observations do not claim that background work is still live.

After a server restart, Sedes reopens threads in the background once the
server is ready when a message it sent in the past 24 hours has no recorded
end. A turn that is still running shows its spinner, and one that finished
while the server was down shows the unacknowledged-completion dot, without
opening each thread. Older messages, turns started outside Sedes (for example
from another client of the same Codex app-server), and Pi SDK threads still
update when you open the thread.

## Adjust chat width

When the Chat panel has room to expand, open **Chat width** using the
horizontal-arrow icon beside **Find in thread**. Drag the slider or use its
arrow keys to adjust the transcript. **Wide** uses the available Chat panel
width, leaving room for the history rail and scrollbar. The composer has its
own centered width. The reasoning and background work indicators line up with
the transcript.
The client stores the preferred transcript width locally across threads and
reloads. When the Chat panel narrows, its available space limits the displayed
width. The preferred width returns when there is room again.

## Navigate the chat history rail

On desktop, the history rail appears to the left of the conversation when
the Chat panel is at least 900 pixels wide. A small blue caret points to
the current message. Your messages have gray marks. Agent messages and
callback results have blue marks.

Hover over a mark or focus it with the keyboard to preview the source,
message, and reply. Click it or press Enter to jump there. Use **Bookmarks**
in the thread header to find saved turns.

On mobile, press and hold the dot on the right to see the same message
colors. Slide up or down to preview a message and release to jump to it.

## Find text in a thread

On narrow screens, Bookmarks and thread settings stay in the main thread
header, alongside the automation button when the thread has an automation.
Expand the thread toolbar to show **Find in thread** followed by the worktree
picker on one row. Search opens below that row. Collapsing the toolbar hides
search and keeps its query for the next time you open it.

Choose **Find in thread** in the thread header. Type a query, then use Enter or
**Next match** and Shift+Enter or **Previous match**. Optional controls match
case or whole words. The result-position rail can jump directly to a match.

Search covers rendered conversation items and Activity summaries currently
available to the browser. It excludes hidden controls and content that was not
loaded in activity-summary mode. If you need tool details to be searchable,
enable detailed activity first. A just-submitted optimistic message becomes
eligible only after confirmed provider history replaces it.

## Notify a thread or read a turn summary

After choosing a recipient in Notifications, use **Notify** in an ended turn’s footer to send that turn, including one from history. You can send it with automatic notifications off or silenced. The recipient’s own turns are excluded. The recipient can publish a summary, keep the original wording, or do other work.

If [Main only](settings.md#notifications) skips a group member’s completion,
the original reply stays visible. There is no automatic summary or summary
playback for that completion. You can still use **Notify** to request a
summary and play it manually.

With **Turn completed → Send to thread** enabled, a successful background Claude subagent can trigger a separate reply in its parent thread. Each such reply can reach the recipient and receive its own summary, including when no client is open. A status update or a task notice incorporated into a reply already underway does not create another delivery. Opening history does not send old replies.

Open **Reply view** in the composer, **Thread actions**, or the sidebar
thread menu. Choose **Use default**, **Full**, or **Summary**. **Use default**
follows your account setting in Quick settings and Notifications. The choice
is saved per thread across clients. Ordinary new threads and forks start with
**Use default**. **New with same settings** copies the source thread’s choice.

Automatic summaries switch the displayed reply when the thread uses **Summary**. A manual notification makes **Show summary** available and leaves the current view in place. Toggle between Full and Summary at any time. The footer speaker plays whichever version is on screen. In either view, select text to copy or quote it. On mobile, the selection actions open after a one-second pause so you have time to adjust the handles. When question highlighting is enabled, tapping a question opens the quote editor with the wording you see.

Published summaries support the same Markdown formatting and links as full replies.

In **Summary** view, turns without a saved summary show their original reply immediately. A turn with a saved summary reserves its place until the current revision is confirmed. If reconnecting stalls, the original becomes readable. While the summary text loads, **Show full reply** lets you switch back immediately.

## Bookmark important turns

Use **Bookmark response** in the footer below the assistant’s response. Running
turns can be bookmarked before reply text arrives, including during thinking or
tool activity. The response preview stays empty until reply text is
available. Finished turns can also be bookmarked,
including stopped or failed turns. A reply that continues without a new prompt,
such as Claude’s reply after a background task finishes, can be bookmarked once
it has reply text.

The **Bookmarks** button in the thread header shows every saved turn with both
the initiating user prompt and a preview of the whole assistant response,
including text after steering or question answers. A bookmark for a reply without
a prompt is labeled with that reply. If the turn’s prompt was still being
confirmed when you bookmarked it, the bookmark gains the prompt once the turn
finishes and its message is confirmed. A bookmark made during a reply
initially saves the response so far. Its saved preview expands when more of the
same reply is available in the loaded finished turn. It retains the saved text
if loaded history omits or changes that text. If you leave before the turn
finishes, reopening it allows the preview to expand. You can remove a bookmark
while its turn is still running.

Select a bookmark to jump to the first assistant text in that turn, even when
it is outside the currently loaded history window. If the turn has no response
text, the bookmark opens its activity, failure details, or empty response footer
instead. Remove a bookmark from the turn itself or from the Bookmarks list.
Bookmarks follow the user across browsers, and sidebar rows show their count.

Bookmarks mark turns in the current thread; they do not copy content, change
provider history, or create a global bookmark library.

## Fork from a completed turn

Use **Fork from here** on a completed turn to create a separate thread whose
native history includes that turn. The source conversation continues on its
own branch.

On mobile and touch devices, the inline **Fork from here** button asks
**Fork from this point?**
before creating the new thread. Choose **Cancel** to stay in the conversation
without forking. Desktop mouse actions and the thread menu keep their existing
behavior.

Provider capabilities determine when forking is available:

- Pi SDK, native Pi, and Codex can fork an explicitly selected completed turn while later
  source work is active.
- Claude forks require the source to be idle, with no background agents or
  commands still running in it. Some Claude turns cannot be forked at, such as
  a turn that ended without a final answer or one before Claude compacted the
  conversation; the turn's fork action shows why. If the newest completed turn
  is one of these, **Fork** explains why instead of forking an older turn.
- Generic **Fork** may use a provider-supported latest snapshot; otherwise it
  uses the newest eligible completed turn.

A child inherits eligible settings and records its source lineage. Detaching or
reattaching its sidebar lineage changes organization, not history. Grok, OpenCode, and
Antigravity do not currently offer Sedes native fork support.

A Claude fork of an earlier turn can include background work that had not
finished by that turn. That work keeps running only in the source. The child
shows a notice saying so, and any results appear in the source thread.

If a fork fails or needs recovery, its thread explains why. **Recover fork** retries
the same fork. **Discard this fork** removes the unfinished fork without
retrying it; confirm with **Discard fork**. Tasks and Workpads added to the
unfinished fork move to its project. It is not offered once the provider
has returned the fork's copy, because **Recover fork** can then finish it
without contacting the provider again. A copy the provider already made is
left untouched. For Pi and Claude forks Sedes never imports it as a thread; a
Codex copy may later appear as a separate thread. **Start a new fork** appears
only when another attempt could succeed.

## Respond to approvals and questions

Provider approvals and structured questions appear above the composer. The
transcript remains available while you answer.

- Decision buttons submit immediately.
- Questionnaires keep local answers while you move between questions and can
  submit an explicitly unanswered response.
- Secret answers are masked and use an ephemeral response path.
- Escape never stops the turn or submits blank answers; use **Stop** to stop
  the turn. An open note or Other editor uses Escape to close or clear itself,
  and the unanswered-question confirmation uses it to return to the questions.

For a review the agent assigned to another thread, you can
[let the coordinator handle worker requests](tool-policies.md#handle-requests-from-workers).
You can still answer directly while a request is pending.

Sedes imposes no interaction timeout. An attended approval mode remains
attended, including during automations. For exact behavior, see
[Blocking interactions](../internals/blocking-interactions.md).

## Arrange panels

A thread's workbench has six panels: Chat, Files, Workpads, Pages, Tasks, and
Terminals. On desktop, the stage has five regions: the Middle, and Left,
Right, Top, and Bottom around it. Each region shows one panel. By default Chat
is in the Middle; Files, Workpads, Pages, and Tasks are on the Right; and Terminals is
at the Bottom.

Opening a panel shows it in its region. The panel that region showed is
hidden but stays loaded, so its drafts, scroll, and editor content survive; it
returns only when you open it again. Hiding a panel or moving it away leaves
its region empty, and the rest of the stage grows to fill the space. Selecting
a thread shows its Chat wherever Chat is.

The workbench bar above the panels has a button for each loaded panel, in the
order Chat, Files, Workpads, Pages, Tasks, Terminals. A filled button means the panel
is visible; an outlined one means it is loaded but hidden. Select a button to
hide a visible panel or show a hidden one in its region. The **Panels** menu
(▾) lists every panel with its state, such as **On the right** or **Loaded,
hidden**:

- Select a row to open that panel in its place.
- Use the button at the end of a row to open the panel in another region,
  which becomes its place.
- **Reset layout** leaves Chat alone in the Middle, closes the other panels,
  and restores the default places, asking first if unsaved changes would be
  lost. Panel sizes are kept.

Each panel header has these controls:

- **Maximize** fills the stage with the panel; the others stay loaded behind
  it. **Restore**, Escape, or opening another panel returns the layout as it
  was. Escape is left to a focused text field or terminal, or an open menu or
  dialog. Maximize isn't saved.
- **✕** closes the panel and unloads it, and asks first if unsaved changes
  would be lost. Chat's ✕ only hides it; on phones Chat has none.
- **⋯ → Move to** puts the panel in the Middle, Left, Right, Top, or Bottom.
  For a panel on the Left or Right, **Full height** lets its region take the
  corners it shares with Top and Bottom; for Top or Bottom, **Full width**
  does the same with Left and Right. When two regions want the same corner,
  the most recent choice wins. By default the sides run full height and Top
  and Bottom span the Middle only.

Drag the divider beside a panel to resize it, or double-click the divider to
return it to its default size. Chat keeps a 360px minimum width. Where each
panel opens, which panels are loaded, the corner choices, and sizes are saved
on this device and shared by every thread. The Terminals panel and its tabs
belong to each thread; see [Terminal panes](terminals.md). Pages lists only the
selected thread's published HTML documents; see [HTML previews](html-previews.md).
The update adding Pages resets this device's saved panel arrangement and sizes
once and removes obsolete device-layout records. Thread terminal tabs remain.

When the window is too small for the visible panels' minimum sizes, Sedes
hides the regions you used least recently and announces which. It never hides
Chat or the Middle. Hidden panels stay loaded and come back when there is room.

On phones and other narrow screens, the workbench shows one panel at a time:
use the bar's buttons or the **Panels** menu to switch. Files, Workpads, Pages,
and Tasks each take the whole stage while in front. Regions, Maximize, and Move to
don't apply. Returning to Chat uses the same retained state rather than
rebuilding the file view.

Chat is home on a phone. Closing or hiding another panel returns to Chat, and
so does Android Back, or browser Back from Terminals. A panel you hide or go
back from stays loaded, and its button brings it back as you left it. In Tasks
and Workpads, Android Back first returns from an open task or workpad to the
list. Pages follows the same sequence: document, page list, then Chat. Hiding
Pages retains its selected revision but releases the live HTML frame; unsent
form values are not saved. On Android, Back from Chat opens the navigation drawer.

Previous: [Core concepts](concepts.md) · Next:
[Organize and reuse work](organize-work.md)
