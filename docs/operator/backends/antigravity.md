# Antigravity

Sedes runs the official Google Antigravity CLI through ACP on the selected
execution host. Local, SSH, and outbound Linux/macOS environments use the same
provider runtime. The remote runtime remains owned by the persistent sidecar
when the browser, main Sedes process, or SSH carrier disconnects.

## Install and authenticate

Install `agy` on each execution host using Google's
[CLI installation instructions](https://antigravity.google/docs/getting-started?tab=cli).
This integration admits stable Antigravity **1.5.14 or newer within major 1**,
ACP version 1, and the required native session capabilities. Windows is not
currently qualified for this backend.

```sh
agy --version
agy acp --help
agy acp --login
```

Complete sign-in as the account running the Sedes execution service. Google's
[ACP guide](https://antigravity.google/docs/cli/acp) describes interactive
authentication, including hosts reached over SSH. Sedes reuses native
authentication; it does not copy credentials from main to a remote host.

## Configure

In **Settings > Execution**, add an Antigravity backend and choose its execution
environment. `executablePath` optionally selects the absolute host path to
`agy`; otherwise Sedes resolves it on that host. `geminiDirectory` optionally
selects an absolute native configuration directory. Its default is the host
account's `.gemini` directory. `initializationTimeoutMs` defaults to 30000.

Each execution environment supports one enabled Antigravity backend, with
multiple connection targets for different defaults. This conservative ownership
reservation also applies when separate profile paths are configured: default,
explicit, and symlinked paths may refer to the same native store, and preparing
configuration never probes a remote filesystem to guess their identity.

On a connected SSH or paired host, saving the first backend or an additional
target applies it as soon as the sidecar confirms the settings. Running turns
and terminals continue. Changes to provider startup settings apply to the next
native runtime. If you need them immediately, stop the existing backend after
its work settles.

The backend kind is `antigravity`, connection kind `antigravity_acp`, and
configured protocol release `1.5.18`. Connection configuration accepts:

```json
{
  "defaults": {
    "modelId": "gemini-3.8-flash",
    "thinkingLevel": "low",
    "modeId": "default",
    "skipToolPermissions": false
  }
}
```

Values must match the installed provider's live catalog. The example is not
an entitlement promise. Model policies filter native model and reasoning
identifiers; model availability and reasoning choices are rechecked before
delivery. A disposable native session discovers each model's actual reasoning
options without changing the user's session.

Native modes are exact provider identifiers. Antigravity controls the behavior
of `plan`, `auto`, native permissions, and workspace trust.

In a thread's **Thread actions > Antigravity mode** menu, choose Default,
Accept edits, Auto, or Plan when the installed provider advertises that choice.
The preference is saved for that thread and applied before its next prompt.
**Keep native mode** clears the preference and preserves the provider's current
choice; it does not restore the target's initial default. The menu describes a
next-turn preference, not confirmation of a currently active permission mode.

If a saved mode such as Auto disappears, select an advertised replacement or
**Keep native mode** explicitly. Update the target default separately for new
threads. Sedes checks the saved mode before starting a session when it has
current catalog evidence. A rejection at this point leaves the draft in place.

If the attached session rejects a setting before the prompt is sent, Sedes
names the setting and keeps the message as **Not sent**. On an idle thread
you can change the mode while later messages remain queued. Choose **Restore**
on the unsent message to return it to the composer, then send it again in
the same session. Restoring or dismissing the failed message releases later
queued work. If delivery remains uncertain, resolve recovery before retrying.

Saved Agents inherit the target's mode default and can override it with a
qualified mode the target currently advertises. If the target stops advertising
the selected mode, the editor marks it unavailable and the Saved Agent cannot
start a thread with that selection.

### Tool permissions

In **Settings → Backends**, edit an Antigravity connection and enable
**Skip tool permission prompts** to start new threads on that connection
with prompts skipped. This also applies to new threads created from Saved
Agents. The default is off. It is independent of the mode, including
**Accept edits**. Changing the default leaves existing threads alone.
Imported native conversations start with native permissions.

On a settled thread, open **Thread actions > Antigravity permissions** and choose
**Skip tool permission prompts**. Sedes closes that thread's ACP process and
reopens the same native conversation with `--dangerously-skip-permissions` on
the next attachment. The ACP process and its native subagents can run commands
and edit files as the execution account without prompting. Use this option on
an isolated execution host. Choose **Use native permission policy** to reopen
under the host's normal Antigravity policy.

Wait for running turns, background work, approvals, and unresolved deliveries
to settle before switching. Enabling the override also requires queued work to settle.
When restoring native permissions, inputs that are still queued can run under
the restored policy. Sedes checks the new process's launch setting before
sending.

Antigravity still applies provider-enforced exceptions. Plan review and questions
can still pause a turn. See [Google's ACP flags](https://antigravity.google/docs/ide/extensions/acp/#flags).

### Environment variables

Startup and per-thread environment definitions are resolved on the execution
host. Secret-file paths refer to that host. Provider identity and Sedes authority
variables are controlled by the runtime. Sedes disables automatic CLI updates
for processes it owns; upgrade the installed executable deliberately.

## Sessions and lifecycle

Native conversation databases remain in
`<geminiDirectory>/antigravity-cli/conversations/`. Sedes stores scoped thread
bindings, desired settings, and application receipts, not a duplicate transcript.
History viewing reads SQLite in a read-only transaction and does not start or
resume Antigravity. Archiving in Sedes does not delete native conversations.

Foreground readiness and background activity are separate. Commands, scheduled
work, and subagents can outlive a prompt and produce new messages or permission
requests. While the CLI still holds a prompt open for background work, Send
remains unavailable even after the foreground reply finishes. A standalone
quota notice after a proven executor failure leaves the turn failed, with the
quota message visible when you reopen the thread. If a subagent fails on quota,
Antigravity 1.5.18 can report the failure to its parent on the child's behalf.
Once native records confirm the child failed and both the launching and
report-handling executions ended, the subagent stops counting as active.
Either parent execution can finish with a final reply that requests no tools.
Stop and Send can then recover when all other work has settled. Pending work and undelivered
outcomes block ordinary runtime retirement. A disconnected runtime is not evidence that work stopped.

**Steer** and returning agent results can reach a running conversation while
next-turn work remains in Sedes Queue. A pending permission pauses steering.
If the host cannot confirm native activity before accepting a Steer, Sedes
keeps it pending and rechecks the target when the activity becomes clear.
If the host confirms that foreground work ended before it accepted the
request, Sedes keeps the input at its original queue position. Antigravity
can still consume an admitted input in a later turn. At the limit of 32
active prompts, a server-chosen Steer can return to Queue when the host
confirms it refused the input before admission. An explicit Steer reports
that refusal for review.

Update remote sidecars with the server for these steering changes. Earlier
sidecars with the same runtime capability can report a single refusal for
both an open permission and a finished turn. Sedes then shows **Not sent**
because it cannot safely choose between waiting and moving the input to Queue.

When Antigravity records that a timer was canceled before its first firing,
Stop can finish without waiting for a notification from that timer. If the
notification already arrived, Stop waits for the thread to finish handling it.
Upgrade the server and its remote Antigravity sidecars together so the displayed
task count and Stop use the same timer evidence.
An older sidecar holding an affected thread can still report it as active work
even after the server shows zero background tasks. When the environment row
lists the thread as blocking the upgrade, review the impact and confirm
**Upgrade and restart** to install the fix.

Remote instances require an execution sidecar advertising
`antigravity_runtime` capability 10. Upgrade main and the sidecar together before
enabling this backend. There is no local fallback when a remote host is offline.
Reconnect restores exact retained session authority; it does not replay an
uncertain submission or silently create another session.
If the sidecar itself is replaced, for example after the host container
restarts, Sedes rebuilds the backend once the replacement is ready and open
settled threads reattach. Threads with a pending permission, unresolved
operation, or background work that was running before the restart stay
disconnected until you review them and restart the Antigravity backend.

After an interrupted upgrade, check the environment status and the original
upgrade result. Once the replacement service is ready, review the current
backend impact and retry **Stop** or **Restart** on Antigravity to finish
unconfirmed cleanup. If the service stopped and its reply was lost, retry
**Stop** once the host can confirm that the service is absent. Other backends
that closed cleanly can reconnect independently. A lost connection or an
empty impact preview alone cannot confirm cleanup. Update main and the
sidecar together so a backend Stop can also recover a lost release reply
on the same service.

Attached idle threads continue checking for native changes so background work
remains observable. Unchanged history reuses its validated snapshot and avoids
repeated transcript projection, usage accounting, and full-history SSH transfer.
SQLite reading and decoding run in a dedicated worker on the execution host.
Streaming refreshes are coalesced; permission and operation events are still
processed promptly. This optimization does not mark background work complete
or turn an uncertain submission into an accepted one.

Receipts have explicit bounds: a runtime retains at most 256 unacknowledged
creations and 4096 total creation identities; a resident session retains 4096
operation identities, with 128 additional slots reserved for cancellation and
permission cleanup. Acknowledging a receipt preserves its identity and result
until its owner retires. Capacity refuses new effects before delivery rather
than forgetting an identity that could be replayed. After settling pending work
and outcomes, retire the session or restart the idle backend runtime to rotate
these bounds. Unidentified creation attempts with uncertain outcomes remain
blocked until an explicit forced runtime Stop proves owned process cleanup;
Sedes never adopts an unrelated native conversation to resolve them.

Unproven process cleanup fences new work across that backend runtime. Recovery
observations and cleanup controls remain available. A failed close does not
authorize a competing runtime or prove that native background work stopped.

Antigravity 1.5.14 can leave a token-generating native subagent running after
ACP cancellation. Sedes reports an uncertain Stop and fences further input
until cancellation is positively proved; it does not report the child stopped.
Retry Stop after native work settles, or explicitly force Stop on the backend
runtime when owned process shutdown is intended.

A later fresh native snapshot can prove that an uncertain Stop drained its
original inputs and background work. Sedes then settles that exact receipt and
clears the input fence without replaying cancellation. Unknown native receipts
continue to require explicit retirement when no such proof exists. An uncertain
setting change needs a subsequent exact native setting observation; transcript
text and cached settings do not prove a configuration or permission decision.

Child completion needs its exact native message receipt as well as terminal
child history. Some native system messages omit the event kind and child
identity; these do not prove a particular child notification was consumed.
Sedes retains the pending obligation rather than inferring completion from
message text or timing.

## Account quota

On Linux, an attached personal Google OAuth thread can show the remaining
included quota for the backend's native CLI profile. Sedes reads the CLI's
built-in `/usage` command on the execution host when an eligible thread
attaches, then every five minutes while a thread remains attached. Opening the
details or changing models reuses that observation.

Each read uses a private temporary home and app-data directory seeded only
with the selected profile's OAuth credential. Native conversations, settings,
MCP servers, and plugins stay outside the quota process's profile. Sedes
removes the temporary copy during cleanup, including any credential refresh
the CLI writes there. A missing credential skips the command. Google stores
the CLI telemetry choice with the signed-in account.
See [CLI configuration keys](https://antigravity.google/docs/cli/reference#configuration-keys-settingsjson).

The signed-in ACP catalog supplies model IDs and labels. Direct GPT IDs are
covered by fixture tests. The live catalog used for qualification offered Gemini,
Claude and Orchestrator models. The composer uses the selected model ID to show
the tighter five-hour or weekly limit for its family. Gemini IDs, including
`gemini-pro-orchestrator` and its variants, show Gemini quota. Claude and GPT
IDs show their shared quota. Details list both families when available and
omit unset reset times. Unknown model families, expired
windows and incomplete readings have no line for the affected family.

The CLI reports profile quota without an account ID or plan. Stop and relaunch
the backend after changing the CLI login. Thread tool settings such as
`TMPDIR` and `TZ` can differ while sharing the same CLI profile. A thread
using a different profile or alternative credentials cannot use this reading.

With the Quota tool enabled, an agent can also request a check of the
backend profile without opening a conversation. Only a matching attached
thread can show that reading in its composer. A profile match cannot prove the
same account is still signed in after a login change.

For SSH and outbound hosts, update the server and sidecar together. Remote
quota requires `antigravity_account_usage@2`. An explicit refresh can borrow a
temporary connection. Browsing detached history never starts a check.
Quota works independently of usage recording and Provider Pulse. A failed
quota read leaves the conversation available.

## Capability boundaries

Thread renames are local to Sedes, for drafts and bound threads while idle or running.
The saved title takes precedence over subsequent native discovery titles on both
local and remote execution hosts. It does not rename the conversation in `agy`.
Renaming a draft also preserves that title after its first send binds the native
session. Before an explicit rename, native discovery can refresh the displayed title.

The first integration supports native session discovery, creation, streaming,
passive paged history, conversation-scoped Steer, model/reasoning selection, permission decisions and native
choice questions, staged files and image input, Saved Agents, automation policy,
native token usage, and Sedes tools through Native MCP or CLI. Both tool surfaces support Progressive and Individual presentation with the current thread policy checked on every call. Capabilities are evaluated for the installed runtime.

Exact conversation forks, managed provider terminals, and native generated-image
artifacts are not currently advertised. Native Antigravity tools and its own configured
MCP servers remain provider-owned. See the
[capability matrix](index.md#capability-differences) for the current shared controls.

## Troubleshooting

Verify the executable and native sign-in on the execution host, then inspect the
backend's runtime status in Settings. Authentication failure does not authorize
Sedes to copy another host's credentials. A native schema mismatch fails closed
instead of replacing missing history with a new session.

If runtime retirement reports outstanding work, inspect the thread and resolve
pending interactions or use the scoped Stop control. Do not remove native
databases or kill unrelated `agy` processes to clear the status.

Developer contracts and qualification details are in
[Antigravity internals](../../internals/backends/antigravity.md).
