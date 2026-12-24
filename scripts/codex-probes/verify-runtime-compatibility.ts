import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import {
  RawCodexAppServerClient,
  probeEnvironment,
} from "./raw-app-server-client.mjs";
import { startMockResponsesServer } from "./mock-responses-server.mjs";
import {
  CODEX_APP_SERVER_RELEASE,
  decodeCodexServerNotificationParams,
  type OfficialCodexClientRequestResult,
} from "../../src/server/provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import {
  codexThreadListMethod,
  codexThreadReadMethod,
  codexThreadResumeMethod,
  codexThreadTurnsListMethod,
  codexThreadItemsListMethod,
} from "../../src/server/backends/codex/codex-c1-protocol.js";
import {
  CODEX_C2_MAX_CATALOG_ITEMS,
  CODEX_SPEED_FEATURES,
  codexExperimentalFeatureListMethod,
  decodeCodexC2Notification,
  type CodexC2NotificationMethod,
  codexModelListMethod,
  codexThreadStartMethod,
  codexTurnStartMethod,
  codexThreadSettingsUpdateMethod,
} from "../../src/server/backends/codex/codex-c2-protocol.js";
import { codexThreadForkMethod } from "../../src/server/backends/codex/codex-c4-protocol.js";

import type { CodexRpcMethod } from "../../src/server/backends/codex/rpc/codex-rpc-client.js";

import { CODEX_RUNTIME_TESTED_THROUGH_RELEASE } from "../../src/server/backends/codex/codex-release-guard.js";
import {
  verifyReviewedSchemaDelta,
  type ReviewedSchemaDelta,
} from "./reviewed-schema-delta.js";

type CandidateMetadata = {
  release: string;
  protocolRelease: string;
  readStateMetadata: boolean;
  itemLocalTimestamps: boolean;
  itemsRevision: boolean;
  agentMessageFileEnvironment: boolean;
  functionCallOutputMetadata: boolean;
  featureNameFilter: boolean;
  platforms: {
    nodePlatform: string;
    nodeArch: string;
    executableSha256: string;
  }[];
};
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const baselineRoot = path.join(
  repositoryRoot,
  `protocol/codex-app-server/${CODEX_APP_SERVER_RELEASE}`,
);
const candidate = process.argv[2] ?? "";
assert(
  candidate && path.isAbsolute(candidate),
  "Supply the absolute candidate executable path.",
);
const release = process.argv[3] ?? CODEX_RUNTIME_TESTED_THROUGH_RELEASE;
assert(/^\d+\.\d+\.\d+$/.test(release), "Supply a reviewed stable release.");
assert(
  process.argv.length <= 4,
  "Usage: verify:codex-runtime -- /absolute/path/to/codex [release]",
);
const metadata: CandidateMetadata = JSON.parse(
  await readFile(
    path.join(baselineRoot, `runtime-compatibility/${release}.json`),
    "utf8",
  ),
);
assert.equal(metadata.release, release);
assert.equal(metadata.protocolRelease, CODEX_APP_SERVER_RELEASE);
const schemaDelta: ReviewedSchemaDelta = JSON.parse(
  await readFile(
    path.join(
      baselineRoot,
      `runtime-compatibility/${release}-schema-delta.json`,
    ),
    "utf8",
  ),
);
assert.equal(schemaDelta.schemaVersion, 1);
assert.equal(schemaDelta.release, release);
assert.equal(schemaDelta.parserRelease, CODEX_APP_SERVER_RELEASE);
assert.deepEqual(Object.keys(schemaDelta.profiles).sort(), [
  "experimental/json-schema",
  "experimental/typescript",
  "stable/json-schema",
  "stable/typescript",
]);
const platform = metadata.platforms.find(
  (entry) =>
    entry.nodePlatform === process.platform && entry.nodeArch === process.arch,
);
assert(platform, "No reviewed candidate artifact for this platform.");
const sha256 = createHash("sha256")
  .update(await readFile(candidate))
  .digest("hex");
assert.equal(sha256, platform.executableSha256);
const temporaryRoot = await mkdtemp(
  path.join(os.tmpdir(), "sedes-codex-compatibility-"),
);
const codexHome = path.join(temporaryRoot, "home");
const workspace = path.join(temporaryRoot, "workspace");
const clients: QualificationClient[] = [];
let fixture: Awaited<ReturnType<typeof startMockResponsesServer>> | undefined;
const checkedMethods = new Set<string>();

// The existing bounded transport initializes in stable mode. Override only the
// initialize capability for a second connection; framing and cleanup stay shared.
class QualificationClient extends RawCodexAppServerClient {
  experimental: boolean;
  readonly observedNotifications: string[];
  constructor(experimental: boolean, home = codexHome) {
    const observedNotifications: string[] = [];
    super({
      codexBinary: candidate,
      cwd: workspace,
      environment: probeEnvironment(home),
      notificationObserver: (notification: { method: string; params: unknown }) => {
        observedNotifications.push(notification.method);
        if (notification.method === "thread/readState/changed") {
          assert(metadata.readStateMetadata);
          decodeCodexServerNotificationParams(
            notification.method,
            notification.params,
          );
        }
      },
    });
    this.experimental = experimental;
    this.observedNotifications = observedNotifications;
  }
  override request<Result>(method: string, params: unknown, timeoutMs?: number) {
    if (method === "initialize")
      params = {
        ...Object(params),
        capabilities: { experimentalApi: this.experimental },
      };
    return super.request<Result>(method, params, timeoutMs);
  }

  async nextDecoded<Method extends CodexC2NotificationMethod>(method: Method) {
    const { params } = await this.nextNotification(method);
    return decodeCodexC2Notification(method, params);
  }
}
async function call<Params, Result>(
  client: QualificationClient,
  codec: CodexRpcMethod<Params, Result>,
  params: Params,
): Promise<Result> {
  const wireResult = await client.request(
    codec.method,
    codec.encodeParams(params),
  );
  const result = codec.decodeResult(wireResult);
  assert(wireResult && typeof wireResult === "object");
  // Check the validated wire fields that the Sedes projections may discard.
  for (const [method, field] of [
    ["thread/list", "readStates"],
    ["thread/read", "readState"],
  ] as const) {
    if (codec.method === method) {
      assert.equal(Object.hasOwn(wireResult, field), metadata.readStateMetadata);
    }
  }
  if (codec.method === "turn/start") {
    const start = wireResult as OfficialCodexClientRequestResult<"turn/start">;
    assert.equal(start.turn.clientTurnId, null);
  } else if (codec.method === "thread/turns/list") {
    const page = wireResult as OfficialCodexClientRequestResult<"thread/turns/list">;
    for (const turn of page.data) {
      assert.equal(turn.clientTurnId, null);
      assert.equal(turn.metadata, null);
    }
  }
  if (codec.method === "thread/resume" || codec.method === "thread/turns/list") {
    // These fixture threads have persisted, paginated items. The revision
    // describes native storage and must stay out of the projected response.
    assert.equal(Object.hasOwn(wireResult, "itemsRevision"), metadata.itemsRevision);
    if (metadata.itemsRevision) {
      assert("itemsRevision" in wireResult);
      const revision = wireResult.itemsRevision;
      assert(typeof revision === "string" && revision.length > 0, `Missing ${codec.method} itemsRevision`);
    }
    assert(result && !Object.hasOwn(result, "itemsRevision"));
  }
  checkedMethods.add(codec.method);
  return result;
}
async function tree(root: string, prefix = ""): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  for (const entry of (
    await readdir(path.join(root, prefix), { withFileTypes: true })
  ).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory())
      for (const [name, bytes] of await tree(root, relative))
        result.set(name, bytes);
    else result.set(relative, await readFile(path.join(root, relative)));
  }
  return result;
}

async function verifySpeedDiscovery(client: QualificationClient, threadId: string) {
  const params = { threadId, limit: CODEX_C2_MAX_CATALOG_ITEMS };
  const names = Object.values(CODEX_SPEED_FEATURES);
  // Only the control query bypasses the production three-name request gate.
  const control = codexExperimentalFeatureListMethod.decodeResult(
    await client.request("experimentalFeature/list", params),
  );
  const result = await call(client, codexExperimentalFeatureListMethod, { ...params, names });
  assert.equal(control.nextCursor, null);
  assert.equal(result.nextCursor, null);
  const expected = control.data.filter(feature => names.some(name => name === feature.name));
  assert.deepEqual(expected.map(feature => feature.name).sort(), [...names].sort());
  assert(control.data.length > expected.length);
  assert.deepEqual(result.data, metadata.featureNameFilter ? expected : control.data);
  return { unfilteredRows: control.data.length, requestedRows: result.data.length };
}

/** Another caller can deliver tool output on a shared app-server. Sedes only reads it. */
async function verifyStandaloneOutputs(model: Awaited<ReturnType<typeof startMockResponsesServer>>) {
  const client = new QualificationClient(true);
  clients.push(client);
  await client.start();
  const { thread } = await call(client, codexThreadStartMethod, {
    cwd: workspace, ephemeral: false, historyMode: "paginated",
  });
  const threadId = thread.id;
  const input = { threadId, input: [] };
  const releaseResponse = model.hold([
    { type: "response.created", response: { id: "held" } },
    { type: "response.output_item.done", item: { type: "message", role: "assistant",
      id: "held-message", content: [{ type: "output_text", text: "fixture" }] } },
    { type: "response.completed", response: { id: "held", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]);
  let turnId: string;
  try {
    const started = codexTurnStartMethod.decodeResult(await client.request("turn/start", {
      ...input, toolOutput: { name: "fixture", output: "opening", retain: true },
    }));
    turnId = started.turn.id;
    const turnStarted = await client.nextDecoded("turn/started");
    assert.equal(turnStarted.turn.id, turnId);
    const steered = codexTurnStartMethod.decodeResult(await client.request("turn/start", {
      ...input, toolOutput: { name: "fixture", output: "steer", kind: "automation", retain: true },
    }));
    assert.equal(steered.turn.id, turnId);
  } finally {
    releaseResponse();
  }
  const completed = await client.nextDecoded("turn/completed");
  assert.equal(completed.turn.id, turnId);
  assert.equal(completed.turn.status, "completed");
  const page = await call(client, codexThreadItemsListMethod, { threadId, turnId, limit: 10 });
  const expected = metadata.functionCallOutputMetadata
    ? [["opening", null, undefined], ["steer", "automation", true]]
    : [["opening", undefined, undefined], ["steer", undefined, undefined]];
  const saved = page.data.flatMap(({ item }) => item.type === "functionCallOutput"
    ? [[item.output, item.kind, item.isSteer]] : []);
  assert.deepEqual(saved, expected);
  for (const method of ["item/started", "item/completed"] as const) {
    const live = [];
    for (let index = 0; index < page.data.length && live.length < expected.length; index++) {
      const { item } = await client.nextDecoded(method);
      if (item.type === "functionCallOutput") live.push([item.output, item.kind, item.isSteer]);
    }
    assert.deepEqual(live, saved);
  }
  await client.close();
}

/** Exercise the request baseline fixed by session config, not only RPC readback. */
async function verifyReasoningSessionBaseline(): Promise<{
  omittedSessionEffortReproduced: boolean;
  startResumeForkBaseline: string;
  resumeSourceEffort: string;
  forkSourceEffort: string;
  websocketRequests: number;
}> {
  const home = path.join(temporaryRoot, "effort-home");
  await mkdir(home);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const requests: any[] = [];
  let consumed = 0;
  let requestArrived: (() => void) | undefined;
  server.on("connection", (socket) => socket.on("message", (frame) => {
    const request = JSON.parse(frame.toString());
    requests.push(request);
    requestArrived?.();
    const id = `effort-response-${requests.length}`;
    socket.send(JSON.stringify({ type: "response.created", response: { id } }));
    if (request.generate !== false) socket.send(JSON.stringify({
      type: "response.output_item.done", item: { type: "message", role: "assistant",
        id: `effort-message-${requests.length}`, content: [{ type: "output_text", text: "effort fixture complete" }] },
    }));
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    } }));
  }));
  const nextRequest = async () => {
    if (requests.length === consumed) await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        requestArrived = undefined;
        reject(new Error("reasoning_baseline_websocket_request_timeout"));
      }, 10_000);
      requestArrived = () => { clearTimeout(timeout); requestArrived = undefined; resolve(); };
    });
    return requests[consumed++];
  };
  const model = {
    ...JSON.parse(await readFile(path.join(repositoryRoot, "scripts/codex-probes/speed-fixture-model.json"), "utf8")),
    slug: "sedes-effort-fixture", default_reasoning_level: "high",
    supported_reasoning_levels: [{ effort: "low", description: "Low" }, { effort: "high", description: "High" }],
    supports_reasoning_effort_updates: true,
  };
  const catalog = path.join(home, "models.json");
  await writeFile(catalog, JSON.stringify({ models: [model] }));
  await writeFile(path.join(home, "config.toml"), `model = "${model.slug}"
model_catalog_json = ${JSON.stringify(catalog)}
model_reasoning_effort = "none"
model_provider = "sedes_effort_fixture"
approval_policy = "never"
sandbox_mode = "read-only"
[model_providers.sedes_effort_fixture]
name = "OpenAI"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = true
request_max_retries = 0
stream_max_retries = 0
[features]
apps = false
plugins = false
reasoning_effort_override = true
`, { mode: 0o600 });
  const open = async () => {
    const client = new QualificationClient(true, home);
    clients.push(client);
    await client.start();
    return client;
  };
  const startParams = { model: model.slug, cwd: workspace, approvalPolicy: "never" as const,
    sandbox: "read-only" as const, ephemeral: false, historyMode: "paginated" as const };
  const sessionConfig = { model_reasoning_effort: "high" };
  const verifyTurn = async (client: QualificationClient, threadId: string, expectedBaseline: string, effort: "high" | "low" = "high") => {
    const warmup = await nextRequest();
    assert.equal(warmup.generate, false);
    assert.equal(warmup.reasoning.effort, expectedBaseline);
    const turn = await call(client, codexTurnStartMethod, { threadId, model: model.slug, effort,
      input: [{ type: "text", text: "Return the offline fixture response.", text_elements: [] }] });
    const request = await nextRequest();
    assert.notEqual(request.generate, false);
    assert.equal(request.reasoning.effort, expectedBaseline);
    const completed = await client.nextDecoded("turn/completed");
    assert.equal(completed.turn.id, turn.turn.id);
    assert.equal(completed.turn.status, "completed");
    return request;
  };
  const baselineClients: QualificationClient[] = [];
  try {
    // Negative control: turn/start selects High, but the already prewarmed
    // request baseline remains the invalid None inherited from config.toml.
    const omitted = await open(); baselineClients.push(omitted);
    const stale = await call(omitted, codexThreadStartMethod, startParams);
    const staleRequest = await verifyTurn(omitted, stale.thread.id, "none");
    assert(staleRequest.input.some((item: any) => item.type === "configuration_update" && item.reasoning?.effort === "high"));
    await omitted.close();

    const fresh = await open(); baselineClients.push(fresh);
    const started = await call(fresh, codexThreadStartMethod, { ...startParams, config: sessionConfig });
    await verifyTurn(fresh, started.thread.id, "high");

    // Persist independent Low sources so High on resume/fork cannot be
    // explained by restoring an already-High source session or last turn.
    const lowSource = async () => {
      const source = await call(fresh, codexThreadStartMethod, {
        ...startParams, config: { model_reasoning_effort: "low" },
      });
      assert.equal(source.reasoningEffort, "low");
      await verifyTurn(fresh, source.thread.id, "low", "low");
      return source.thread.id;
    };
    const resumeSource = await lowSource();
    const forkSource = await lowSource();
    await fresh.close();

    const resumed = await open(); baselineClients.push(resumed);
    const resume = await call(resumed, codexThreadResumeMethod, { threadId: resumeSource, model: model.slug, config: sessionConfig, excludeTurns: true });
    assert.equal(resume.reasoningEffort, "high");
    await verifyTurn(resumed, resumeSource, "high");
    const fork = await call(resumed, codexThreadForkMethod, { threadId: forkSource, model: model.slug, config: sessionConfig });
    assert.equal(fork.reasoningEffort, "high");
    await verifyTurn(resumed, fork.thread.id, "high");
    return { omittedSessionEffortReproduced: true, startResumeForkBaseline: "high",
      resumeSourceEffort: "low", forkSourceEffort: "low", websocketRequests: requests.length };
  } finally {
    await Promise.allSettled(baselineClients.map(client => client.close()));
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}
try {
  await Promise.all([mkdir(codexHome), mkdir(workspace)]);
  const environment = probeEnvironment(codexHome);
  assert.equal(
    execFileSync(candidate, ["--version"], {
      env: environment,
      encoding: "utf8",
      timeout: 10_000,
    }).trim(),
    `codex-cli ${metadata.release}`,
  );
  const inventories: Record<string, number> = {};
  for (const profile of ["stable", "experimental"]) {
    for (const [format, command] of [
      ["typescript", "generate-ts"],
      ["json-schema", "generate-json-schema"],
    ] as const) {
      const output = path.join(temporaryRoot, `${profile}-${format}`);
      await mkdir(output);
      execFileSync(
        candidate,
        [
          "app-server",
          command,
          ...(profile === "experimental" ? ["--experimental"] : []),
          "--out",
          output,
        ],
        { env: environment, stdio: "pipe", timeout: 60_000 },
      );
      const expected = await tree(
        path.join(baselineRoot, "official", profile, format),
      );
      const actual = await tree(output);
      verifyReviewedSchemaDelta(
        expected,
        actual,
        schemaDelta.profiles[`${profile}/${format}`]!,
      );
      inventories[`${profile}/${format}`] = actual.size;
    }
  }
  fixture = await startMockResponsesServer();
  await writeFile(
    path.join(codexHome, "config.toml"),
    `model = "sedes-fixture"\nmodel_provider = "sedes_fixture"\napproval_policy = "never"\nsandbox_mode = "read-only"\n[model_providers.sedes_fixture]\nname = "Sedes deterministic fixture"\nbase_url = "${fixture.baseUrl}"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\nrequires_openai_auth = false\n[features]\napps = false\nplugins = false\n`,
    { mode: 0o600 },
  );
  const stable = new QualificationClient(false);
  clients.push(stable);
  await stable.start();
  await call(stable, codexThreadListMethod, { limit: 1, sourceKinds: [] });
  await assert.rejects(
    stable.request("thread/settings/update", {
      threadId: "00000000-0000-0000-0000-000000000000",
    }),
    (error: any) =>
      error.rpcError?.code === -32600 &&
      error.rpcError.message ===
        "thread/settings/update requires experimentalApi capability",
  );
  await stable.close();
  const client = new QualificationClient(true);
  clients.push(client);
  await client.start();
  const models = await call(client, codexModelListMethod, {
    includeHidden: true,
  });
  const started = await call(client, codexThreadStartMethod, {
    cwd: workspace,
    approvalPolicy: "never",
    sandbox: "read-only",
    ephemeral: false,
    historyMode: "paginated",
  });
  const threadId = started.thread.id;
  const speedDiscovery = await verifySpeedDiscovery(client, threadId);
  const notification = await client.nextNotification("thread/started");
  const threadStarted = decodeCodexServerNotificationParams("thread/started", notification.params);
  assert.equal(threadStarted.thread.id, threadId);
  await call(client, codexThreadSettingsUpdateMethod, {
    threadId,
    model: "sedes-fixture",
    effort: "high",
  });
  const settings = await client.nextDecoded("thread/settings/updated");
  assert.equal(settings.threadId, threadId);
  assert.equal(settings.threadSettings.effort, "high");
  assert.deepEqual(settings.threadSettings.disabledPluginIds, []);
  fixture.enqueue([
    { type: "response.created", response: { id: "qualification-response" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        type: "message",
        role: "assistant",
        id: "qualification-message",
        content: [],
      },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      item_id: "qualification-message",
      delta: "fixture complete",
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "message",
        role: "assistant",
        id: "qualification-message",
        content: [{ type: "output_text", text: "fixture complete" }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "qualification-response",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
  const turn = await call(client, codexTurnStartMethod, {
    threadId,
    input: [
      { type: "text", text: "Return the fixture response.", text_elements: [] },
    ],
  });
  assert.equal(turn.turn.rootTurnId, turn.turn.id);
  const turnStarted = await client.nextDecoded("turn/started");
  assert.equal(turnStarted.turn.clientTurnId, null);
  assert.equal(turnStarted.turn.rootTurnId, turn.turn.id);
  const completed = await client.nextDecoded("turn/completed");
  assert.equal(completed.turn.clientTurnId, null);
  assert.equal(completed.turn.rootTurnId, turn.turn.id);
  for (const method of ["item/started", "item/completed"] as const) {
    let assistantSeen = false;
    for (let index = 0; index < 2; index++) {
      const event = await client.nextDecoded(method);
      assert.equal(event.threadId, threadId);
      for (const field of ["startedAtMs", "completedAtMs"] as const) {
        assert.equal(Object.hasOwn(event.item, field), metadata.itemLocalTimestamps);
      }
      if (metadata.itemLocalTimestamps) {
        const field = method === "item/started" ? "startedAtMs" : "completedAtMs";
        assert.equal(event.item[field], "startedAtMs" in event ? event.startedAtMs : event.completedAtMs);
      }
      if (event.item.type === "agentMessage") {
        assert.equal(event.item.fileEnvironment, metadata.agentMessageFileEnvironment ? null : undefined);
        assistantSeen = true;
      }
    }
    assert(assistantSeen);
  }
  const delta = await client.nextDecoded("item/agentMessage/delta");
  assert.equal(delta.delta, "fixture complete");
  assert.equal(delta.threadId, threadId);
  assert.equal(completed.threadId, threadId);
  assert.equal(completed.turn.id, turn.turn.id);
  assert.equal(completed.turn.status, "completed");
  const receiptIndex = client.observedNotifications.indexOf(
    "thread/readState/changed",
  );
  if (metadata.readStateMetadata) {
    assert(receiptIndex >= 0, "Native read-state notification must be observed.");
    assert(receiptIndex < client.observedNotifications.indexOf("turn/completed"));
  } else {
    assert.equal(receiptIndex, -1);
  }
  assert.equal(fixture.requestCount, 1);
  await client.close();
  const resumedClient = new QualificationClient(true);
  clients.push(resumedClient);
  await resumedClient.start();
  const read = await call(resumedClient, codexThreadReadMethod, {
    threadId,
    includeTurns: true,
  });
  assert.equal(read.thread.turns.length, 1);
  assert.equal(read.thread.turns[0]?.rootTurnId, turn.turn.id);
  assert(
    read.thread.turns[0]?.items.some(
      (item) =>
        item.type === "agentMessage" && item.text === "fixture complete",
    ),
  );
  const resumed = await call(resumedClient, codexThreadResumeMethod, {
    threadId,
    excludeTurns: true,
  });
  assert.equal(resumed.thread.id, threadId);
  assert.equal(resumed.reasoningEffort, "high");
  const resumedWithTurns = await call(resumedClient, codexThreadResumeMethod, {
    threadId,
  });
  assert.equal(resumedWithTurns.thread.turns[0]?.rootTurnId, turn.turn.id);
  const turns = await call(resumedClient, codexThreadTurnsListMethod, {
    threadId,
    limit: 10,
    itemsView: "notLoaded",
  });
  assert.equal(turns.data.length, 1);
  assert.equal(turns.data[0]?.rootTurnId, turn.turn.id);
  const items = await call(resumedClient, codexThreadItemsListMethod, {
    threadId,
    turnId: turn.turn.id,
    limit: 10,
  });
  assert(items.data.length > 0);
  for (const entry of items.data) {
    if (entry.item.type === "agentMessage") {
      assert.equal(entry.item.fileEnvironment, metadata.agentMessageFileEnvironment ? null : undefined);
    }
    for (const field of ["startedAtMs", "completedAtMs"] as const) {
      assert.equal(Object.hasOwn(entry.item, field), metadata.itemLocalTimestamps);
      if (metadata.itemLocalTimestamps) assert.equal(entry.item[field], entry[field]);
    }
  }
  const fork = await call(resumedClient, codexThreadForkMethod, {
    threadId, model: resumed.model, config: { model_reasoning_effort: "high" },
  });
  assert.notEqual(fork.thread.id, threadId);
  assert.equal(fork.reasoningEffort, "high");
  const forkRead = await call(resumedClient, codexThreadReadMethod, {
    threadId: fork.thread.id,
    includeTurns: true,
  });
  assert.equal(forkRead.thread.turns.length, 1);
  assert.equal(forkRead.thread.turns[0]?.rootTurnId, turn.turn.id);
  assert(
    forkRead.thread.turns[0]?.items.some(
      (item) =>
        item.type === "agentMessage" && item.text === "fixture complete",
    ),
  );
  await verifyStandaloneOutputs(fixture);
  const reasoningSessionBaseline = await verifyReasoningSessionBaseline();
  console.log(
    JSON.stringify(
      {
        release: metadata.release,
        parserRelease: CODEX_APP_SERVER_RELEASE,
        platform: `${process.platform}/${process.arch}`,
        executableSha256: sha256,
        reviewedOfficialArtifactInventories: inventories,
        schemaDeltaVerified: true,
        speedDiscovery,
        localAgentMessageFileEnvironment: metadata.agentMessageFileEnvironment ? "null" : "omitted",
        standaloneOutputKindAndSteerPresent: metadata.functionCallOutputMetadata,
        experimentalGateRejected: true,
        readStateMetadataPresent: metadata.readStateMetadata,
        itemLocalTimestampsPreserved: metadata.itemLocalTimestamps,
        readStateNotificationBeforeCompletion: metadata.readStateMetadata
          ? true
          : null,
        notificationsValidated: [
          ...(metadata.readStateMetadata ? ["thread/readState/changed"] : []),
          "thread/started",
          "thread/settings/updated",
          "turn/started",
          "turn/completed",
          "item/started",
          "item/completed",
          "item/agentMessage/delta",
        ],
        methodsValidated: [...checkedMethods].sort(),
        modelIds: models.data.map((model) => model.id),
        deterministicProviderRequests: fixture.requestCount,
        persistentTurnResumedAfterRestart: true,
        executionSettingsPreservedOnResumeAndFork: true,
        forkHistoryPreserved: true,
        rootTurnLineagePreserved: true,
        nullableClientTurnIdAccepted: true,
        experimentalNullTurnListMetadataAccepted: true,
        ...(metadata.itemsRevision
          ? { resumeAndTurnListItemsRevisionValidatedAndDiscarded: true }
          : { resumeAndTurnListWithoutItemsRevisionAccepted: true }),
        reasoningSessionBaseline,
        liveProviderVerified: false,
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  if (fixture) await fixture.close();
  await rm(temporaryRoot, { recursive: true, force: true });
}
