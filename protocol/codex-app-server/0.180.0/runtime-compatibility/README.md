# Codex runtime qualification against the 0.180.0 parser

Sedes uses one generated 0.180.0 app-server profile. The minimum supported
Codex executable remains 0.177.1 and the tested-through release is 0.180.0.
See the [operator guide](../../../../docs/operator/backends/codex.md#version-compatibility)
for the Sedes server and sidecar rollout.

[Release provenance](../release.json) and the runtime records below identify
the source tags, npm packages and executable hashes. The schema inventories
compare each runtime's stable and experimental TypeScript and JSON Schema
exports with the pinned profile. Only the probes use runtime-specific
expectations. They check every exported file against the reviewed hashes.

## Linux x64 offline checks

| Codex | Schema comparison | Runtime | Command approval | Lifecycle and Speed |
| --- | --- | --- | --- | --- |
| [0.177.1](0.177.1.json) | [Inventory](0.177.1-schema-delta.json) | [Results](0.177.1-linux-x64.json) | [Results](0.177.1-interactions-linux-x64.json) | [Results](0.177.1-lifecycle-speed-linux-x64.json) |
| [0.179.0](0.179.0.json) | [Inventory](0.179.0-schema-delta.json) | [Results](0.179.0-linux-x64.json) | [Results](0.179.0-interactions-linux-x64.json) | [Results](0.179.0-lifecycle-speed-linux-x64.json) |
| [0.180.0](0.180.0.json) | [Inventory](0.180.0-schema-delta.json) | [Results](0.180.0-linux-x64.json) | [Results](0.180.0-interactions-linux-x64.json) | [Results](0.180.0-lifecycle-speed-linux-x64.json) |

- Runtime checks cover model discovery, turn submission, streaming, timing,
  read state, history pagination, restart, forks and reasoning settings.
  Resume and turn listing omit `itemsRevision` on 0.177.1. Sedes validates
  and discards the revision when supplied on 0.179.0 and 0.180.0.
- In both live notifications and saved history, 0.180.0 supplied a null
  `agentMessage.fileEnvironment` in the local fixture. A separate caller
  opened a turn with unclassified tool output, then steered it with an
  automation. Sedes accepted the opening `kind: null` and the later
  `kind: "automation"` with `isSteer: true`. Both older runtimes omitted
  these fields.
- With the same loaded thread, the three-name Speed query returned 3 of
  255 features on 0.180.0. The 0.177.1 and 0.179.0 runtimes returned all
  249 and 254 features respectively. The three settings matched the
  unfiltered control on every version.
- Approval probes verify that a declined command never executes and the
  model fixture receives the rejection.
- [MCP history](0.180.0-mcp-history-linux-x64.json) checks 14 native tool
  results in both legacy and paginated stores. It covers cold resume after
  compaction on 0.180.0 and reading both formats created by 0.177.1 and 0.179.0.
- Lifecycle and Speed checks cover owned stdio, external Unix sockets and a
  persistent sidecar. They exercise native Goals, subagent inheritance, archive
  and restore, provider selection and recovery from transport loss. Active
  resume cases check streamed text and a pending approval across managed
  TUI settings confirmation and reattachment. On both the Unix socket and
  sidecar, 0.179.0 and 0.180.0 replayed the unfinished items. On 0.177.1 a
  trailing delta triggered a history refresh that recovered the reply.
- [Speed request ordering](0.180.0-active-speed-ordering-linux-x64.json)
  tests service-tier publication using a deterministic Unix-socket relay.
- [Creation crash behavior](../evidence/d1-empty-thread.json) and
  [MCP isolation](../evidence/d2a-mcp-isolation.json) record native observations.
  The raw isolation probe leaves application authorization and direct shell
  environment negatives unproven.
- The tool refresh probe passed ten isolated scenarios, including
  configuration reloads, retained subscribers and active turns.

Use complete stock Linux x64 native npm packages. Set `MINIMUM_CODEX` to the
absolute 0.177.1 executable path and `PREVIOUS_CODEX` to the 0.179.0 path.

```sh
unset NODE_ENV
export SEDES_SPEED_NATIVE_EXECUTABLE="$PWD/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
npm run check:codex-protocol
npm run build:sidecar
qualify_codex_runtime() {
  npm run verify:codex-runtime -- "$1" "$2" &&
  npm run verify:codex-interactions -- "$1" "$2" &&
  SEDES_SPEED_NATIVE_EXECUTABLE="$1" node_modules/.bin/vitest run --no-file-parallelism --reporter=verbose \
    tests/integration/codex-active-speed-native.test.ts tests/integration/codex-runtime-native.test.ts
}
qualify_codex_runtime "${MINIMUM_CODEX:?Set the 0.177.1 executable path}" 0.177.1
qualify_codex_runtime "${PREVIOUS_CODEX:?Set the 0.179.0 executable path}" 0.179.0
qualify_codex_runtime "$SEDES_SPEED_NATIVE_EXECUTABLE" 0.180.0
npm run verify:codex-mcp-history -- "$MINIMUM_CODEX" "$PREVIOUS_CODEX"
npm run probe:codex-d1
npm run probe:codex-d2a
npm run probe:codex-tool-refresh
node scripts/codex-probes/verify-active-speed-ordering.mjs
```

## Linux x64 authenticated checks

On 2026-12-24 UTC, the [opt-in suites](../../../../docs/developer/development.md)
used the pinned 0.180.0 executable and new test threads. The older runtimes
were tested offline only with this parser.

- `test:real-codex` passed 14 cases across fixtures and authenticated
  `gpt-5.6-luna` sessions, including the managed TUI rerun. The initial run
  passed all daemon and persistent sidecar cases, including streaming,
  Stop and recovery after a sidecar attachment restart. Four TUI checks failed
  on the updated model label. All five TUI cases passed after the expected
  label was updated.
- `test:real-codex-agent-tools` passed all four cases with the built Sedes
  CLI and native MCP listener. They covered CLI skill discovery, individual
  and progressive tool access, and reading text from a page screenshot.
  The pinned test CLI uses `--effort low` to avoid a deprecation warning
  from the earlier config override.

The separately gated image generation test and remote SSH canary did not run.
The macOS arm64 and x64 executables and archives were checked for integrity
only. Native desktop execution requires verification on each target platform.
