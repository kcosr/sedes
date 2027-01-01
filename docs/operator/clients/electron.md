# Electron desktop client

Sedes includes an Electron desktop project that packages the same compiled
frontend as the browser and Android clients. It is a **buildable preview
client**, not a signed or notarized desktop release.

The application loads bundled frontend assets from the fixed
`capacitor-electron://localhost` origin. On first launch, it opens a connection
chooser with saved Direct HTTP(S) and managed SSH connections to separately
operated servers. The full distribution also includes one built-in **Local**
connection. Every choice must pass
the normalized server session handshake before entering the application; the
application inventory then arrives through its SSE snapshot and replay stream.

See [Packaged clients](index.md) for the shared architecture, connection
comparison, compatibility policy, and security boundary.

Files HTML previews and published page revisions run in opaque-origin sandboxed
`srcdoc` iframes inside trusted wrappers. They receive an expiring URL for
one saved file snapshot or page revision, never the paired credential,
and cannot call Electron plugins or access application storage. The document
policy blocks network resources, workers, forms, network frames, and browser
permissions. The wrapper's `frame-src 'none'` blocks its child from navigating
to any network document. Only the bundled main renderer may initiate a wrapper
frame; only that wrapper may initialize the local `srcdoc` child. Frame
redirects and page-initiated document navigation are also denied by the
Electron main process. The existing sandbox, context isolation, bundled
application origin, and default-deny permissions remain required.
These browser policies do not constitute an operating-system network sandbox;
see [the runtime network limits](../page-previews.md#rendering-and-isolation).

Saved revisions contain authored content rather than a frozen copy of the
trusted wrapper; the server applies current host security code when serving
them. All clients load page previews automatically when in or near view unless
that local browser recorded a failed render or an attempt interrupted before
cleanup for the same connection profile, server and signed-in identity.
Recovery distinguishes each thread, page and revision or each workspace,
root, file and saved version. Managed Local uses a stable server identity, so changing
its local port on restart preserves this protection. Such a card requires a
manual **Retry** action, as does unavailable recovery storage.
Closing or unloading a responsive preview clears that attempt's pending marker.
Origin and native API isolation do not promise a separate renderer process or
CPU budget. A script that does not yield can freeze its renderer, and a
JavaScript timeout cannot interrupt it.

## Distribution profiles

| Profile | Contents | Connections |
| --- | --- | --- |
| `client` | Electron, bundled frontend, credential/connection/download plugins | Direct HTTP(S) and managed SSH |
| `full` | Client profile plus the slim server runtime and Electron-compatible native addons | Local, Direct HTTP(S), managed SSH |

The native main process reads an immutable packaged profile manifest. A client
build hides Local and rejects native Local startup. A Local preference left by
a previous full installation does not start a server in client mode; its saved
preference and state are preserved for a later full installation. Changing
renderer preferences cannot enable the omitted backend.

Build each profile explicitly:

```sh
env -u NODE_ENV npm run electron:package -- --profile client
env -u NODE_ENV npm run electron:package -- --profile full
```

Add `--dir` for an unpacked package. Outputs are separated under
`electron/dist/client/` and `electron/dist/full/`, and artifact names include
`sedes-client` or `sedes-full`, the version, OS, and architecture. Existing
`electron:build`, `electron:run`, and `electron:smoke` commands use full by
default. For profile-specific preparation and verification:

```sh
env -u NODE_ENV npm run electron:sync -- --profile client
env -u NODE_ENV npm run electron:verify -- --profile client
env -u NODE_ENV npm run electron:verify -- --profile full
```

Each package build starts a fresh profile output directory. Prior output is
preserved under `electron/dist/previous-<profile>-<unique>/<profile>/`, keeping
its original metadata. `BUILD-INFO.json` records the source commit, branch,
commit timestamp, lock hashes, host, Electron ABI, and validation results;
`SHA256SUMS` covers the current output. Full package verification runs SQLite,
migrations, a real PTY, provider imports, and server HTTP/startup/shutdown checks
with the packaged Electron executable. Remote worker probes use external Node.
The graphical smoke gate additionally needs a secure OS keyring; a failure
there is recorded separately from the native runtime checks.

When previous outputs are no longer needed, run
`env -u NODE_ENV npm run electron:clean -- --profile full` (or `client`).
Cleanup requires an explicit profile and removes only its generated
`previous-<profile>-<six-character-suffix>` directories. It preserves current
output, other profiles, and symlinks. Builds never run this cleanup automatically.

Client builds skip local-server staging and addon compilation. Full builds
consume the same `packages/server-runtime` manifest and independent lockfile
as standalone server distributions, with an Electron-specific native build.
They remove preferred upstream SQLite/PTY prebuilds before source compilation,
retain only runtime build outputs, and prune foreign optional packages at every
nesting level, including Pi's esbuild executables. Remote sidecar native assets
retain their separate external-Node requirements; Electron addons are never
substituted for them. Full retains the backend's served browser assets to
preserve its HTTP behavior.

Neither profile ships provider CLI executables such as native Pi, Codex,
Claude Code, Grok, OpenCode, or Antigravity. Codex's build-time
package is retained in the development tree for protocol generation; desktop
staging copies only its small protocol release metadata. Claude's SDK JavaScript
and Pi provider libraries are included only in full. Executable paths and
provider authentication remain operator responsibilities.

## What the Electron package provides

- The full Sedes frontend in a dedicated desktop window.
- In full, a packaged, current-platform Sedes server runtime for Local.
- Multiple named, device-local direct or managed SSH connection profiles.
- HTTP(S) API, SSE, and WebSocket connectivity to the selected server.
- A narrow native connection runtime that owns the full profile's Local server and uses
  the system OpenSSH client for managed SSH loopback forwarding.
- A narrow native download plugin that streams validated workspace files and saved HTML pages
  bytes to a user-selected destination.
- Application terminal panes and the Codex managed-TUI presentation for
  eligible threads when the desktop account has a compatible Codex CLI
  installed or the backend configures its canonical `tuiExecutablePath`.

The full package contains the compiled Sedes server, its statically compiled backend
dependencies, workers, and native modules built for the current operating
system, architecture, and Electron ABI. It does not contain a standalone Node
distribution, user configuration, application state, provider credentials,
provider executables, provider-native conversation stores, or repository source
and tests. The Claude Agent SDK and Pi runtime are application libraries rather
than installed provider commands; native Pi, Claude Code, Codex, Grok, OpenCode,
Antigravity, authentication, and
native stores remain separately installed for the desktop account. Direct and
SSH connections continue to use the separately operated server's runtime and
state.

## Build prerequisites

- Node.js 24.18 or newer and npm 11 or newer
- the root repository installed with `env -u NODE_ENV npm ci`
- native build prerequisites expected by Electron/electron-builder for the
  current host platform
- a graphical desktop for interactive runs
- `xvfb-run` for the automated runtime smoke test on headless Linux

Install the root dependencies first:

```sh
env -u NODE_ENV npm ci
```

The Electron shell has its own lockfile and build dependencies. The profile
orchestrator installs that subproject with `npm --prefix electron ci`; a normal
root install does not download Electron. The full backend uses the shared
server-runtime lock, with addons built for Electron.

The committed project pins Electron, electron-builder, and the pre-1.0
`@capawesome/capacitor-electron` adapter. Treat adapter upgrades as native
platform changes and rerun the full sync, runtime smoke, and package
verification.

Build each release artifact on a host or CI runner whose operating system and
CPU architecture match the artifact. The Local staging step uses that host's
platform, architecture, Electron ABI, and native provider packages; it is not
a cross-compilation step. Run `npm run electron:verify -- --profile PROFILE`
for each selected profile on every Linux, macOS, or Windows target. Build and
verify Windows profiles on Windows; Linux checks do not establish Windows
or macOS compatibility. macOS previews use free ad hoc signing (`mac.identity`
is `-`) so Sedes and its helpers have signatures matching their bundle IDs.
This lets macOS attribute Local Network permission to Sedes when launched from
Finder. These signatures do not establish an Apple-verified publisher.
Checksum-bound sidecar native artifacts retain their original bytes and are
covered by the app's resource seal; verification checks their manifest hashes.
macOS release distribution additionally requires an Apple certificate identity
and notarization on macOS; override `mac.identity` when configuring a release.
Windows distribution requires its own code-signing setup. Preview builds are
suitable only for deliberate local testing.

## Use managed Local

Managed Local is included in full. It runs on Linux, macOS, and Windows. Pi isolated-workspace execution
requires Linux and an executable Bubblewrap installation at `/usr/bin/bwrap`.
When that runtime is unavailable, Local still starts normally and Pi runs
directly in the selected project; the isolated-workspace selector is not shown.

Native Windows Local uses the built-in Windows PowerShell and .NET Framework
for owned-process Job Objects and private attachment ACLs. Those components
must remain available to the desktop account. If their launch or access-control
checks fail, the operation fails instead of using weaker cleanup or permission
checks. Normalized Windows drive and UNC paths are supported for workspace
files; device namespaces and alternate data streams are not workspace paths.
Windows file operations revalidate canonical paths against open-file identity,
with the same external-writer race limitation documented for macOS in
[Workspace files](../../internals/workspace-files.md#known-limitations).

After installing dependencies on a Windows checkout, run
`npm run test:windows-runtime` for deterministic native process-tree, file
identity, and attachment ACL tests. This command requires Windows and does not
use a live model provider. Run `npm run electron:verify` separately for the
packaged client. Linux model tests do not replace these native Windows checks.

The verified Job Object cleanup applies to owned stdio processes. Windows PTY
sessions still use node-pty/ConPTY cleanup and do not yet provide the same
independent confirmation that every descendant has exited.

Choose **Local** when work should run on the desktop account and does not need
to continue after Electron exits. Electron launches its packaged server on an
ephemeral `127.0.0.1` port, admits only the fixed Electron application origin,
and keeps execution configuration in its private database. Use Settings for
workspace grants and provider targets. The renderer cannot choose the server
executable, listener, bootstrap path, or state path.

Choose the narrowest practical local workspace roots in Settings. Saved grants
belong to this Local server and do not follow a switch to another connection.

On first use, Electron creates a private `managed-local` subtree beneath its
platform user-data directory. That subtree owns `server.json` and the complete
Local application state. Common user-data parents are the operating system's
per-user application-data location for Sedes, such as
`~/.config/Sedes` on Linux, `~/Library/Application Support/Sedes` on macOS, or
`%APPDATA%\Sedes` on Windows; platform packaging can vary the parent name. Stop
Electron and inspect the installed application's actual user-data directory
before backup or manual configuration changes.

Electron owns the installation bootstrap; backend and model policy are edited
in the Local server's Settings, not in its connection chooser or startup JSON.
An old execution-configuration file requires explicit import before cutover.
Stop Electron before migration.
Invalid bootstrap fails visibly on the Local card. Never point another Sedes
process or worktree at the same state directory.

The packaged Pi SDK still uses the desktop account's provider/model setup.
Codex, Claude, Grok, and other provider-owned executables, accounts,
authentication, and native conversation stores remain external prerequisites
when enabled in Settings. Packaging a backend dependency does not install
or authenticate those provider runtimes.

Electron hydrates Local's `PATH` from the desktop account's login shell on
macOS and Linux before starting the server, then preserves inherited entries.
This lets a Finder-launched application discover operator-installed `codex`,
`claude`, and `grok` commands using the same backend rules as a directly run
server. Each backend also accepts an optional canonical absolute executable
override when normal `PATH` lookup is not appropriate.

Local is an application-session process, not a background service. Electron
stops it on application exit without an extra prompt. **Switch connection**
opens the chooser without stopping it. Choosing Direct or SSH asks for
confirmation because active Local agents and terminals will end. After
confirmation, Local remains alive only while the candidate is validated; a
failure or cancellation restores Local, while a successful candidate is not
shown until Electron has stopped the exact Local instance. No successful
switch leaves a hidden Local server running.

## Connect to a separately operated server on the same host

Use a Direct profile instead of managed Local when another process or service
already operates Sedes on the same machine.

1. In the schema-version-11 bootstrap file, admit the Electron application origin:

   ```json
   "packagedClients": ["electron"]
   ```

   Then build and start Sedes:

   ```sh
   env -u NODE_ENV npm run build
   SEDES_CONFIG_FILE=/absolute/path/to/server.json npm start
   ```

2. In another terminal, build, synchronize, and launch the desktop client:

   ```sh
   env -u NODE_ENV npm run electron:run
   ```

3. On the connection screen, create a named **Direct** connection with
   `http://127.0.0.1:4784`, then choose **Save & connect**. Later, use
   **Settings → Connection → Switch connection** to return to the same
   chooser, add or edit profiles, or select another server.

HTTP is appropriate for same-machine loopback. It is not private when traffic
crosses a network. `electron:run` always rebuilds and synchronizes
`dist/client` before launching; the endpoint is used for API connections and
never as a remotely loaded renderer page.

After Local or a saved profile successfully completes native setup and the
server session handshake, it becomes the last-selected connection. The
chooser's **Connect automatically at startup** setting is enabled by default, so the desktop app
attempts that profile once on the next launch. Turn it off to require an
explicit connection choice on every launch; the last-selected profile remains
saved. A failed attempt returns to the chooser with an actionable error; it
does not repeatedly retry SSH authentication or silently select another server.

## Connect through managed SSH

Managed SSH is the preferred built-in path to a Sedes daemon installed on a
remote SSH machine. The remote daemon must already be running on its own
loopback interface, and its schema-version-11 bootstrap file must include
`"packagedClients": ["electron"]`. For example, run this on the remote host:

```sh
SEDES_CONFIG_FILE=/absolute/path/to/server.json npm start
```

On the Electron host:

1. Configure a normal system OpenSSH host alias. The alias may define
   `HostName`, `User`, `Port`, `IdentityFile`, `ProxyJump`, and the other
   routing or identity details needed by that installation.
2. Verify that the alias connects and completes host-key and authentication
   handling outside Sedes:

   ```sh
   ssh my-sedes-host
   ```

3. In the Electron chooser, add an **SSH** connection. Enter a name, the exact
   host alias, and the remote Sedes port (default `4784`), then choose
   **Save & connect**.

Electron invokes the system `ssh` executable noninteractively, binds a saved
local port only on `127.0.0.1`, and forwards it to
`127.0.0.1:<remote-port>` as observed by the remote SSH host. The UI accepts an
alias, not a hostname plus a second set of SSH options. User names, keys,
agents, ports, proxy jumps, and `known_hosts` policy remain in the operating
system account's OpenSSH configuration.

The forwarding port is persisted privately for the profile ID, SSH target, and
remote port, preserving the exact local origin to which its credential is
bound. Changing the target selects a distinct origin and requires pairing for
that destination. If the saved port is occupied, connection fails with an
actionable error; stop the occupying process and reconnect. Sedes does not
silently choose a random replacement port or reuse a credential at another
origin.

Sedes cannot prompt for an SSH password, key passphrase, host-key acceptance,
or multifactor challenge. Arrange agent/key access and accept or update the
host key before connecting. If the alias does not work noninteractively for the
same desktop account, fix it outside Sedes. Do not place private keys,
passphrases, or SSH options in a connection name or alias.

Only one managed SSH tunnel is active per Electron application instance.
Switching connections, cancelling setup, closing the application, or losing
the SSH process closes the owned forward. An unexpected loss returns the user
to the chooser rather than falling back to a direct profile. The forward
provides private transport and reachability; the client must separately pair
with Sedes to access its configured local principal.

## Connect through Tailscale Serve

Keep Sedes bound to loopback, put Tailscale Serve in front of it, and admit both
the exact tailnet DNS Host and the Electron application origin:

```sh
SEDES_TAILNET_HOST="$(
  tailscale status --json | jq -r '.Self.DNSName | rtrimstr(".")'
)"
tailscale serve --bg http://127.0.0.1:4784
tailscale serve status
SEDES_CONFIG_FILE=/absolute/path/to/server.json \
  ALLOWED_TAILSCALE_HOSTS="$SEDES_TAILNET_HOST" npm start
```

The selected schema-version-11 bootstrap file must include `electron` in
`packagedClients`.

Save `https://$SEDES_TAILNET_HOST` as a named Direct connection in the desktop
client. Both computers must be on the same tailnet. Use Serve, not Funnel; do
not bind Sedes directly to its Tailscale IP. See
[Operations](../operations.md#tailscale-serve) for the full server-side
procedure and trust boundary.

## Connection credentials

By default, Direct and SSH connections pair with the server using the code or URL from
`sedes auth pair --server URL`, run as that server's operating-system account.
The one-time code is exchanged for a persistent, revocable management
credential. See [Pairing clients](../operations.md#pairing-clients) for expiry
and server-side client listing and revocation.

The native `ClientCredentials` bridge encrypts credentials using Electron
`safeStorage` and binds each stored entry to the profile ID and server origin.
Credentials are separate from connection preferences. Secure storage fails
closed when OS encryption is unavailable, including the Linux `basic_text`
backend; configure an OS keyring rather than accepting plaintext storage.
The renderer needs the credential in memory for authenticated requests, so
native encryption protects persistence, not a compromised active renderer.
Managed Local enrolls automatically using a one-time token delivered over its
private parent/child channel and saves the resulting credential securely,
replacing the credential saved for its previous port. Without secure storage,
Local does not start and reports `local_server_credential_storage_unavailable`
with the keyring guidance.
Local and SSH connections retain their existing lifecycle and forwarding
behavior; the SSH transport itself does not replace Sedes API authentication.

For an explicitly trusted deployment, `SEDES_AUTH_REQUIRED=false` on the server
allows connections without pairing and preserves saved credentials. Launching
Electron with that environment setting also configures its managed Local server
to disable authentication. Local verifies the child's reported policy and shows
**Authentication disabled** under Settings → Connection. It can then start without
an OS keyring; no Local credential is issued or replaced in this mode. Unset the
variable or set it to `true` and restart to restore the default policy.

To enable experimental recorded usage for Managed Local, launch Electron with
`SEDES_EXPERIMENTAL_USAGE=1` and restart its Local server. Electron passes this
setting through unchanged for server validation; unset or `0` keeps accounting
disabled. Direct and SSH-forwarded connections use the remote server's setting.

## Desktop activity

In either desktop distribution, turn on **Settings → General → Desktop activity**
to add Sedes to the macOS menu bar or Windows notification area and pin a small
activity widget. It starts off. The preferences and widget position stay on
this device across connections. Select **Hide while using Sedes** to put the
widget away when the main window has focus. **Hide thread titles** replaces
names with numbers and hides project names in the widget.

- Drag the grip to move the widget. Click its Sedes logo to open the main
  window. Unpin it to use the tray alone. Select the tray icon to see
  **Needs attention**, or use its menu to pin again, open
  Sedes or quit. macOS shows a count alongside the Sedes symbol.
- Counts cover all non-archived threads on the connected server for your
  account, regardless of sidebar filters. Each thread appears once. Waiting
  includes questions and reminders, failures include queue and automation
  issues, then unread replies complete the attention total. Running is separate.
  The [helper reply setting](../../user/settings.md#unread-replies-from-helpers)
  controls which successful replies count as unread across devices.
  A partial indicator means some older forks are still loading or unavailable.
- Select a count, then a row to preview its title, project, status and time.
  The list shows up to 50 recent threads per category. Peeking leaves replies
  unread. Use **Open in Sedes** to see the conversation and handle requests.
  **Dismiss reminder** clears the wake notice and its reminder text across
  clients. If a note is attached, review the warning in the preview first.
  **Mark as read** clears that thread’s unread replies through the
  displayed completion. **Mark all read** covers the entire **Unread replies**
  count, including threads beyond the first 50. It waits for a complete list.
  Newer replies, reminders and requests for input stay intact.
  Sedes acknowledges a completion when its chat is visible in the focused
  main window. The widget never sends system notification banners.
- On macOS and Windows, closing the main window with an active tray keeps the
  connection, managed processes and voice session running. Choose **Quit Sedes**
  to stop them. On Linux, tray support depends on the desktop and closing the
  main window exits Sedes. Wayland manages placement and stacking of the
  separate activity window.

The widget uses the same voice session as the main window. **Off** removes
voice controls. Otherwise, expand the microphone button to choose a destination
and select **Record**. **Reply by voice** on an eligible preview selects that
thread. Neither choice starts the microphone. Recordings started from the
widget and speech sent with its **Send** action leave chat drafts and
attachments alone. **Keep listening** lets you pause while speaking.
Collapse the bar at any time. Active recording and calls remain visible,
and Sedes remembers the expanded or collapsed state. In **Realtime**, use
the waveform to start a GPT call or the phone to call the default thread.
The widget can start, mute and end calls while the main window is hidden.
**Settings → Voice → Bars & shortcuts → In-app voice bar → Hide when floating**
hides the bar below the composer while the pinned widget is visible, even
when collapsed. The tray alone leaves the in-app controls available.

The activity window loads its own bundled files in an isolated session.
The main Sedes window supplies the current activity and available commands.
The widget has no direct server, credential, plugin or microphone access.

## Voice

Both desktop distributions support **OpenAI** and **Own speech server** for
dictation and streamed speech, matching Android's provider choices. Speech
connects directly from the desktop, independently of the Sedes connection.
The server option requires a separately operated, reachable OpenAI-compatible
speech server; Sedes does not install speech models.

1. Open **Settings → Voice** and choose the provider. OpenAI uses the fixed
   `https://api.openai.com/v1` endpoint. For your own server, enter the speech API
   URL, including `/v1` and any reverse-proxy prefix. Use HTTPS, or HTTP on an
   explicitly trusted network.
2. Select **Manage speech credential** and save the OpenAI API key or server
   token in the separate masked credential dialog. It stays in the main process and is
   encrypted with the OS keyring; it is never returned to the application page.
3. Refresh the model catalog and choose recognition and speech models and a
   voice. OpenAI starts with `gpt-live-transcribe`, `gpt-4o-mini-tts`, and `coral`;
   existing saved server preferences are preserved. Your own server must publish
   the Realtime limits required by
   [the speech protocol](../../internals/native-voice.md#speech-protocol-and-capability-discovery).
4. Choose **Input** or **Speak**, then start a recording and grant OS microphone
   access. Input suppresses automatic speech; Speak reads selected notifications.
   Both modes support eligible **Auto-listen** follow-ups. Automatic notifications
   also require your Sedes **Settings → Notifications** policy to permit voice.

In Speak mode, **Announce events** and **Read aloud** apply to the active desktop connection even when the conversation is closed. Choose **Summaries** to play a published summary. **Play response aloud** in the footer reads the displayed full reply or summary. See [summary playback](voice.md#replay-a-reply).
For an agent that sometimes finishes silently, see [blank replies and speech text](voice.md#speech-text).

Direct OpenAI needs outbound TCP 443 to `api.openai.com` for `/v1/models`,
`/v1/audio/speech`, and the secure WebSocket at
`/v1/realtime?intent=transcription`. Its model catalog is advisory; recording
validates the supported model and acknowledged session lifetime independently.
This uses the same HTTP speech workflow as Android. OpenAI has announced that
the current hosted TTS models shut down on January 6, 2027; a future update must
change that workflow before then. See the
[OpenAI speech guide](https://developers.openai.com/api/docs/guides/text-to-speech).

Speech HTTPS and secure WebSockets use the CAs that Node reads from the operating
system's certificate store, in addition to Node's bundled and configured extra roots.
Certificate-chain and hostname validation remain enabled. This trust is set for
Node connections in the main-process thread before speech networking starts;
ordinary Sedes API traffic uses Chromium networking and its own platform trust.
There is no endpoint-specific certificate exception. Restart Sedes after changing
the operating system's trusted certificates. Packaged macOS Keychain integration
still requires validation on the target application; the automated TLS tests
control system-root enumeration on Linux.

The voice bar supplies recording, Send, Cancel, playback, target selection, and
Keep listening controls. In **Input** or **Speak**, hold **Record** or choose
**Rearm after each send** in the Voice sheet, then **Start recording**
or a destination thread. [Hands-free](voice.md#hands-free)
listens again after each successful send. While recording, hold **Send**
or use the switch in the sheet to turn Hands-free on or off without sending.

During Hands-free, the repeat icon stays visible. The icon and bar are purple
when the target chat is visible and red elsewhere. Switching threads before
speech starts changes the current destination. Once
speech begins, the switch applies to the next recording. Wait for **Listening**
before speaking again. If a sound triggers recognition and the automatic
transcript is blank, Hands-free silently listens again with no retry limit.
The normal wait for speech still times out. Tap **Send** to finish the current message.

In **Realtime**, the Voice sheet offers a default thread, volume and the
same **Microphone** picker as dictation. Finish the call before changing
microphones. Choose [**New call defaults**](voice.md#gpt-live-calls-on-android-and-electron)
in **Settings → Voice** for shared call preferences. **Input** and **Speak**
also offer **Recording cues**.
With **Speak** and **Read aloud →
Messages**, enable **Wait for first update** to hear the first spoken reply to
a new turn before listening again. This requires spoken turn progress.
A completed turn's speaker action replays that reply.
The target picker shows backend, project, environment, and thread status. It
lists the saved default first, the viewed thread next if distinct, and the
remaining available threads by most recent activity.
The visible composer's normal delivery path is used when it can accept the
recording; other targets use Sedes direct input. **Keep listening** can span
pauses and recognition segments in memory. Its maximum duration finishes the
recording and sends it through the normal completion path. Send finishes earlier;
Cancel discards unsent speech.

Spoken notifications and explicit reply playback share a bounded queue. During
ordinary playback **Next** skips the current item and **Stop** clears waiting
playback. During Hands-free, **Listen now** skips the wait or first spoken
update and **Stop** ends the session, preserving other replies. Recorded input follows
the normal thread Queue/Steer rules, including the selected composer mode when
configured. Eligible deferred thread switches and listening actions wait for
the source turn and its queued reply playback to finish.

In **Settings → Voice**, **Early reply playback** lets the desktop read a
qualified final answer as it streams. Its sentences share the reply's queue
position and controls. The desktop may prepare one more request while the
current audio drains. See [voice settings and phrasing](voice.md#early-reply-playback).

Voice runs while the application is open, including while minimized.
This includes [Realtime GPT-Live calls](voice.md#gpt-live-calls-on-android-and-electron).
In **Input**, a completion can trigger Auto-listen only while its thread is
visible in the focused Sedes window. Switching to another app drops the pending
request. A screen lock does the same on systems that report it to Electron.
A recording already in progress keeps its destination.
For a managed Local server, set `SEDES_OPENAI_LIVE_API_KEY_FILE` in the
environment used to launch Electron. The app passes the key file path to Local.
Quitting stops voice. [Closing to the tray](#desktop-activity) keeps it running.
Computer sleep stops the current interaction. Waking does not automatically
reopen the microphone. There is no background service, headset-button integration,
saved-recording recovery, or recording restoration after restart. Connection
or device failures stop the affected interaction and report an error. Failed
speech requests and uncertain input submissions are not automatically retried.
If a send loses its response, check the thread before starting another message.
Transient Sedes connection failures automatically restore client controls,
including while voice is Off. This clears queued playback and deferred actions
and does not restart an interrupted recording or send. Authentication and
notification-stream errors require the reconnect or Resume voice action.
Ordinary Sedes messages and composer drafts retain their existing persistence.

Realtime call preferences are shared across your devices on this server.
The audio mode, microphone and default thread are saved on this device.
Default thread selections are scoped to the
configured Sedes connection and authenticated identity. Microphone choices use
the desktop's device IDs and never silently fall back to another input when the
selected device is unavailable. Speech tokens are bound to the exact normalized
speech endpoint, including its path. Changing endpoints does not copy a token
to the new server. Linux requires a secure keyring even if Sedes pairing is off.

Microphone permission is limited to the bundled application's main frame;
generated pages, cameras, and screen capture remain denied. macOS packages carry
a microphone usage description and audio-input entitlement. OS privacy settings
can still deny capture; enable microphone access for Sedes and restart when the
operating system requires it.

## Direct trusted-home-LAN mode

For a deliberately trusted home LAN, Electron can use the bounded wildcard
listener:

```sh
SEDES_CONFIG_FILE=/absolute/path/to/server.json \
  SEDES_BIND_HOST=0.0.0.0 \
  SEDES_TRUSTED_LAN_HOST=192.168.50.51 \
  PORT=8787 npm start
```

The selected schema-version-11 bootstrap file must include
`"packagedClients": ["electron"]` (or include both client types in canonical
order when both are used).

Save `http://192.168.50.51:8787` as a named Direct connection. The socket
receives traffic on all IPv4 interfaces, but application Host validation admits
only loopback, configured tailnet DNS names, and the one exact private IPv4
Host. It does not admit every interface address.

Pairing authentication is required by default, but HTTP exposes the pairing code,
saved bearer credential, and application data on the network. A stolen
management credential can read transcripts, control turns, and access configured
workspace roots and terminal shells. Restrict the port with host and network
firewalls. Prefer Tailscale Serve or another private HTTPS boundary for traffic
that leaves the server host.

## Build, verify, and package

| Command                   | Purpose                                                                                                  | Primary output                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `npm run electron:sync`   | Build Sedes, install Electron dependencies, and synchronize `dist/client` and manifests                  | ignored Electron app/generated content       |
| `npm run electron:run`    | Sync and launch the desktop client                                                                       | interactive application                      |
| `npm run electron:open`   | Sync and open the platform project                                                                       | platform development workflow                |
| `npm run electron:smoke`  | Sync and exercise the source-project Electron renderer and connection fixtures for fast iteration        | runtime smoke result                         |
| `npm run electron:verify` | Sync, package an unpacked app, inspect its contents, and run the unpacked package outside the repository | verified unpacked app under `electron/dist/` |
| `npm run electron:build`  | Sync and ask electron-builder for current-host artifacts                                                 | artifacts under `electron/dist/`             |

Prefix these commands with `env -u NODE_ENV`.

`electron:verify` checks both the synchronized source and the assembled package:

- synchronized files exactly match `dist/client` by listing and SHA-256;
- on macOS, the app passes strict recursive signature verification and the app
  and helper signatures match their bundle IDs with bound property lists;
- the content-security policy retains the expected network and framing rules;
- the renderer origin remains exactly `capacitor-electron://localhost`;
- permission checks and permission requests remain denied except for sanitized
  clipboard writes and audio-only microphone capture from the packaged main renderer;
- the generated plugin manifest contains only the reviewed workspace-download,
  consolidated connection-runtime, and speech plugins;
- the actual Electron renderer connects to disposable HTTP API, SSE, and
  WebSocket endpoints with the expected Origin;
- managed SSH uses the system client with the reviewed noninteractive,
  loopback-only forwarding contract and cleans up its owned process;
- the native download plugin streams a response with exact metadata;
- the packaged payload contains the frontend, Electron adapter, compiled Local
  server and workers, and only the intended current-platform native/runtime
  dependencies while excluding source, tests, credentials, configuration, and
  application or provider state; and
- the actual unpacked application starts Local outside the source tree, loads
  its Electron-ABI native modules, passes health, the normalized session
  handshake, and the initial application SSE snapshot;
  exercises switching and rollback, and leaves no managed child after exit.

The macOS smoke uses the logged-in user's home directory to reach the login
Keychain; its application preferences and managed Local state use disposable
Electron user data. Run it in a logged-in desktop session with an available
Keychain.

Generated `electron/app`, `electron/build`, `electron/generated`,
`electron/vendor`, and `electron/dist` content is ignored and must not be
committed. Build distributable artifacts on their target operating system; do
not assume an artifact built on one OS represents verified support on another.

## Desktop acceptance checks

Windows NSIS installers give the previous uninstaller extended-length temporary
paths, preserving the existing temporary directory and its permissions. This
also covers full-to-client upgrades from older builds whose nested backend
dependencies otherwise fail during removal with a misleading "cannot be closed"
message. The override is process-local and restored before launching Sedes;
saved connections, credentials, and managed Local state are not removed.
Upgrades refresh retained Sedes Start Menu and desktop shortcuts, preserving
intentionally removed shortcuts. Setup launches the installed executable
directly instead of depending on a retained shortcut's shell metadata.
Run `npm run test:windows-installer` after installing the Electron dependencies
to compile and execute isolated NSIS path/upgrade regression fixtures. It never
operates on the installed Sedes application or its registry entries.

Before handing an installer or unpacked preview to another trusted tester, run
`electron:verify` on the target platform and exercise at least:

1. Fresh profile: the application opens the chooser with non-editable Local,
   can start it and save multiple named Direct and SSH profiles, and remains
   usable when any candidate is unavailable.
2. Connection validation: invalid direct schemes, credentials, paths, queries,
   and fragments are rejected. Invalid SSH aliases and ports are rejected;
   **Save & connect**, cancellation, errors, edit, and delete work as shown.
3. Core transport: API calls, SSE replay/reconnect, an active streamed turn,
   and an eligible Codex terminal WebSocket work on the intended network path.
4. With Desktop activity enabled, check tray activation and Quit, moving and
   resizing the widget across displays, focused-window hiding,
   voice collapse and draft preservation. Confirm that a peek preserves unread
   state and opening the thread restores the right chat. On macOS check that
   Sedes stays in the Dock and Cmd-Tab switcher and the pinned widget stays
   visible when another app has focus, including across Spaces and full-screen
   apps. Switch back to Sedes with Cmd-Tab and a third-party app switcher
   after using the widget, minimizing the main window and closing it to the
   tray. Confirm the main window returns and the widget's thread search
   still accepts keyboard input. With the speech credential prompt open,
   switch to a password manager and back. Confirm the prompt retains focus.
   Test logout and restart with Sedes open.
   Check that reloads, quitting and reopening, network interruptions and
   endpoint replacements dispose old streams and recover without combining servers.
   Verify last-successful auto-connect and **Settings → Connection →
   Switch connection** for Local, Direct, and SSH. Opening the chooser from
   Local must retain it; cancelling the stop confirmation or a failed/cancelled
   candidate must restore the same Local process. A successful replacement
   must stop Local before appearing, and application exit must stop it without
   installing a background service. Quitting or switching away from SSH must
   terminate its owned forward.
   For application terminals, closing the panel must detach the view
   without terminating the process. Reopen it from the roster and verify an
   isolated renderer, checkpoint restore without pre-clear output flashing,
   chat-style terminal Find, and quiet healthy connection indicators. Exercise
   the active-tab observer lock and panel-menu **Take control** with a second
   client without first releasing the original controller. Verify that **End
   terminal** removes confirmed process history while natural exit or
   interruption remains inspectable.
5. Files: browse/edit an allowed root and download empty, text, binary, and
   large files; cancel a destination selection and an active transfer; reject a
   changed revision, redirect, invalid metadata, and over-limit response.
6. Application safety: inline code-copy writes to the clipboard and voice can
   request microphone access while clipboard reads, camera access, screen capture,
   external navigation, popups, other permission requests,
   cross-origin frames, and attempts to use Node APIs in the renderer remain
   blocked.
7. Packaging: product name, application ID, version, icons, artifact names,
   install/uninstall behavior, and profile location are correct for the target
   OS.

The smoke script is strong automated coverage of the packaged origin and
transport contract, but it does not replace installer, OS integration, or
interactive feature checks on each supported platform.

## Security boundary

- The renderer uses context isolation and Chromium sandboxing with Node
  integration disabled.
- Permission checks and requests are denied by default. Sanitized clipboard
  write and audio-only microphone capture are allowed from the packaged
  application's exact main-frame origin; clipboard reads, camera access, and
  screen capture remain denied.
- The Sedes window is not a general browser; preserve the platform's navigation
  and new-window guards.
- CSP admits runtime-configured HTTP(S) API/SSE and WS/WSS endpoints, while
  blocking cross-origin frames, objects, and arbitrary form destinations.
- Workspace and saved HTML page downloads cross the native boundary only through the dedicated
  streaming plugin after exact metadata validation.
  Downloads use a user-selected destination and do not open automatically.
  Rebuild the client with the server for client protocol 168 and the shared
  `X-Sedes-Download-Revision` metadata contract. See
  [Download a page](../../user/html-previews.md#download-a-page).
- Managed Local and SSH cross the native boundary only through the consolidated
  connection runtime. Local uses code-owned executable/config/state paths and
  a loopback listener; SSH accepts a restricted host alias and remote port,
  invokes system OpenSSH without a shell, binds only loopback, and never stores
  SSH credentials.
- The server echoes CORS only for the explicitly enabled, code-owned Electron
  origin and does not enable credentialed CORS.
- A saved profile or SSH forward grants no authority by itself and cannot
  bypass server Host, Origin, Fetch Metadata, CORS, or CSRF enforcement.

These controls reduce renderer and cross-origin risk independently of the
paired-client authentication required by the server. A saved profile or network
connection alone does not grant API access.

For the server-side file contract, see
[Workspace Files](../../internals/workspace-files.md).

## Release and distribution readiness

The checked-in Electron project is not ready for public installer distribution.
Currently:

- `electron/package.json` is private and MIT-licensed, with its product version
  synchronized to the root manifest;
- electron-builder uses the provider-neutral application ID
  `dev.sedes.local`;
- its homepage points to the [Sedes repository](https://github.com/kcosr/sedes);
- the build has only macOS ad hoc signing, without Apple certificate signing
  or notarization, Windows code-signing, Linux
  package-signing, or update/publication configuration;
- only a general PNG artwork source is present, without reviewed platform icon
  assets for every target; and
- no CI matrix proves packaged behavior across target operating systems and
  architectures.

Because Local includes Electron-ABI native modules, every artifact is specific
to its build operating system and architecture. A successful build or smoke on
one target is not evidence for another. The feature does not create a
standalone daemon archive, system service, background-after-exit mode, remote
installer, or automatic update channel.

Before calling a desktop artifact a release installer:

1. align package version, license, homepage/repository, author, product ID, and
   artifact naming with the release;
2. finalize platform artwork and installer metadata;
3. define supported OS versions and architectures;
4. configure platform signing and macOS notarization with credentials stored
   outside the repository;
5. build from the final release commit or tag on each target platform;
6. run `electron:verify` and the desktop acceptance checks on each supported
   target;
7. inspect the installed package, ASAR contents, version, signature, and
   uninstall behavior; and
8. publish checksums and traceable build provenance.

Until those gates exist, describe Electron outputs as local development or
preview builds and identify their exact source commit and build platform.
