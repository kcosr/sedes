# Codex 0.177.1 runtime qualification

Sedes uses one generated 0.177.1 app-server profile. The runtime minimum and
tested-through release are both 0.177.1. Codex 0.176.0 introduced nullable
caller turn IDs, experimental turn-list metadata, and additional Enterprise
plan IDs. The new profile admits those native fields. Earlier profiles and
their qualification records are available in Git history.

[Release provenance](../release.json) and [runtime metadata](0.177.1.json)
record the source tag, npm integrity and executable hashes. The
[schema inventory](0.177.1-schema-delta.json) covers the exact stable and
experimental exports. Linux x64 has runtime evidence. The macOS arm64 and
x64 artifacts were checked for integrity.

## Linux x64 offline checks

- [Runtime](0.177.1-linux-x64.json) covers model discovery, turn submission,
  streaming, timing and read-state notifications, history pagination,
  restart, forks, and reasoning settings. It checks the nullable caller turn
  ID and experimental turn-list metadata on stock app-server responses.
- [Command approval](0.177.1-interactions-linux-x64.json) verifies that a
  declined native command never executes and the provider receives the
  rejection.
- [MCP history](0.177.1-mcp-history-linux-x64.json) covers 14 native tool
  results in each history mode, cold resume after compaction, and both
  0.172.0 store formats read through 0.177.1.
- [Lifecycle and Speed](0.177.1-lifecycle-speed-linux-x64.json) covers 14
  cases across owned stdio, external Unix sockets, and a persistent sidecar.
  The cases exercise native Goals, subagent inheritance, archive and restore,
  provider selection, and recovery from transport loss.
- [Speed request ordering](0.177.1-active-speed-ordering-linux-x64.json)
  tests service-tier publication using a deterministic Unix-socket relay.
- [Creation crash behavior](../evidence/d1-empty-thread.json) and
  [MCP isolation](../evidence/d2a-mcp-isolation.json) record native observations.
  The raw isolation probe leaves application authorization and direct shell
  environment negatives unproven.
- The tool refresh probe passed eight isolated Unix-socket scenarios,
  including configuration reloads, retained subscribers and active turns.

Use the complete pinned Linux x64 native npm package for these checks.

```sh
env -u NODE_ENV npm run check:codex-protocol
env -u NODE_ENV npm run verify:codex-runtime -- /absolute/path/to/codex 0.177.1
env -u NODE_ENV npm run verify:codex-interactions -- /absolute/path/to/codex 0.177.1
env -u NODE_ENV npm run verify:codex-mcp-history
env -u NODE_ENV npm run probe:codex-tool-refresh
```

Set `SEDES_SPEED_NATIVE_EXECUTABLE=/absolute/path/to/codex` for
`tests/integration/codex-active-speed-native.test.ts`,
`tests/integration/codex-runtime-native.test.ts`, and
`node scripts/codex-probes/verify-active-speed-ordering.mjs`.

The MCP history probe accepts an optional absolute path to the verified stock
Linux x64 0.172.0 binary to seed both history formats before reading them with
0.177.1.

## Validation limits

These checks use disposable state and loopback inference. Authenticated
provider behavior and native desktop execution on each target operating
system and architecture require separate verification.
