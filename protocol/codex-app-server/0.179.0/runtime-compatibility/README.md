# Codex runtime qualification against the 0.179.0 parser

Sedes uses one generated 0.179.0 app-server profile. The minimum supported
Codex executable remains 0.177.1 and the tested-through release is 0.179.0.
See the [operator guide](../../../../docs/operator/backends/codex.md#version-compatibility)
for the Sedes server and sidecar rollout.

[Release provenance](../release.json) and runtime metadata for
[0.177.1](0.177.1.json) and [0.179.0](0.179.0.json) record source tags, npm
integrity and executable hashes. The [0.177.1](0.177.1-schema-delta.json) and
[0.179.0](0.179.0-schema-delta.json) inventories compare each runtime's stable
and experimental exports with the generated profile. The probes verify every
file against those hashes. Only the probes use the runtime-specific expectations.

## Linux x64 offline checks

- Runtime checks on [0.177.1](0.177.1-linux-x64.json) and
  [0.179.0](0.179.0-linux-x64.json) cover model discovery, turn submission,
  streaming, timing and read-state notifications, history pagination,
  restart, forks and reasoning settings. Resume and turn listing omit
  `itemsRevision` on 0.177.1. On 0.179.0 Sedes validates the returned revision
  and discards it before projection.
- Command approval checks on [0.177.1](0.177.1-interactions-linux-x64.json)
  and [0.179.0](0.179.0-interactions-linux-x64.json) verify that a declined
  native command never executes and the provider receives the rejection.
- [MCP history](0.179.0-mcp-history-linux-x64.json) checks 14 native tool
  results in both legacy and paginated stores. It covers cold resume after
  compaction on 0.179.0 and reading both store formats created by 0.177.1.
- Lifecycle and Speed checks on [0.177.1](0.177.1-lifecycle-speed-linux-x64.json)
  and [0.179.0](0.179.0-lifecycle-speed-linux-x64.json) cover
  owned stdio, external Unix sockets and a persistent sidecar. The cases
  exercise native Goals, subagent inheritance, archive and restore, provider
  selection and recovery from transport loss. The active resume cases verify
  that managed TUI settings confirmation preserves streamed text and a
  pending approval. Both the Unix socket and persistent sidecar cases close
  and reattach the Sedes conversation while a reply is streaming. Codex
  0.179.0 replays unfinished items on resume, restoring the partial reply
  immediately. Codex 0.177.1 sends no replay. In this fixture the trailing
  delta triggers one history refresh that recovers the complete message.
  Additional deltas can trigger further refreshes before the reply finishes.
  Both versions finish with a single model request for the reply.
- [Speed request ordering](0.179.0-active-speed-ordering-linux-x64.json)
  tests service-tier publication using a deterministic Unix-socket relay.
- [Creation crash behavior](../evidence/d1-empty-thread.json) and
  [MCP isolation](../evidence/d2a-mcp-isolation.json) record native observations.
  The raw isolation probe leaves application authorization and direct shell
  environment negatives unproven.
- The tool refresh probe passed ten isolated scenarios, including
  configuration reloads, retained subscribers and active turns.

Use the complete pinned Linux x64 native npm package. Set `PREVIOUS_CODEX`
to the absolute path of the stock Linux x64 0.177.1 executable for the
minimum-version checks and previous-store fixtures.

```sh
unset NODE_ENV
export SEDES_SPEED_NATIVE_EXECUTABLE="$PWD/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
npm run check:codex-protocol
npm run verify:codex-runtime -- "${PREVIOUS_CODEX:?Set the 0.177.1 executable path}" 0.177.1
npm run verify:codex-interactions -- "$PREVIOUS_CODEX" 0.177.1
npm run verify:codex-runtime -- "$SEDES_SPEED_NATIVE_EXECUTABLE" 0.179.0
npm run verify:codex-interactions -- "$SEDES_SPEED_NATIVE_EXECUTABLE" 0.179.0
npm run verify:codex-mcp-history -- "$PREVIOUS_CODEX"
npm run probe:codex-d1
npm run probe:codex-d2a
npm run probe:codex-tool-refresh
npm run build:sidecar
SEDES_SPEED_NATIVE_EXECUTABLE="$PREVIOUS_CODEX" node_modules/.bin/vitest run --no-file-parallelism tests/integration/codex-active-speed-native.test.ts tests/integration/codex-runtime-native.test.ts
node_modules/.bin/vitest run --no-file-parallelism tests/integration/codex-active-speed-native.test.ts tests/integration/codex-runtime-native.test.ts
node scripts/codex-probes/verify-active-speed-ordering.mjs
```

## Linux x64 authenticated checks

On 2026-12-19 UTC, the [opt-in suites](../../../../docs/developer/development.md)
ran with the pinned 0.179.0 executable and new test threads. The 0.177.1
executable was tested offline only with this parser.

- `test:real-codex` passed 14 cases across fixtures and authenticated
  `gpt-5.6-luna` sessions. The live cases covered streaming and Stop through
  a private Unix socket, managed TUI input, and recovery of the turn receipt
  and history after a persistent sidecar attachment restart.
- `test:real-codex-agent-tools` passed all four cases against the freshly built
  CLI and MCP server, including individual and progressive tool discovery
  and reading a page screenshot.

The separately gated image generation test and remote SSH canary did not run.
The macOS arm64 and x64 executables and archives were checked for integrity
only. Native desktop execution requires verification on each target platform.
