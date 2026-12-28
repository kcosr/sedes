import { testAgentToolExecutionAuthority } from "../support/agent-tool-execution-authority.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { ClientControlService } from "../../src/server/domain/client-control-service.js";
import { ClientControlToolService } from "../../src/server/agent-tools/tools/client-control-tools.js";
import { CanonicalInlineAgentToolService } from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import { SourceScopedAgentToolService } from "../../src/server/agent-tools/application/source-scoped-agent-tool-service.js";
import { AgentToolEnvironmentAuthorityResolver, type AgentToolEnvironmentAuthorityReader } from "../../src/server/agent-tools/environment/environment-authority.js";
import type { ThreadAgentToolPolicyRepository } from "../../src/server/db/repositories/thread-agent-tool-policy-repository.js";
import type { ConversationInputRuntimeObservation } from "../../src/server/conversations/conversation-actor-manager.js";
import type { BackendKind } from "../../src/server/backends/contracts.js";
import type { AgentToolAdapter } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import { TurnReplySpeechService } from "../../src/server/domain/turn-reply-speech-service.js";
import { clientCommandSchema, type ClientActionResult } from "../../src/shared/protocol/client-controls.js";
import type { SelectedAssistantResult } from "../../src/shared/protocol/notification.js";
import { serializedUtf8Bytes } from "../../src/shared/protocol/payload.js";

const services: ClientControlService[] = [];
let threadLabel: string | undefined = "Destination";
afterEach(() => { for (const service of services.splice(0)) service.close(); threadLabel = "Destination"; });
const scope = { tenantId: "tenant", principalId: "principal" };
const sourceThreadId = randomUUID(), destination = randomUUID(), sameEnvironment = randomUUID(), missing = randomUUID();
const state = { runtime: { foreground: true, voiceReady: false, interactionActive: false }, settings: null };
const reader: AgentToolEnvironmentAuthorityReader = {
  resolveConfiguredEnvironment: () => undefined,
  resolveBackend: () => undefined,
  resolveTarget: () => undefined,
  resolveConfigurationTarget: () => undefined,
  resolveThreadTemplate: () => undefined,
  resolveRuntimeReceipt: () => undefined,
  resolveConfigurationMutation: () => undefined,
  resolveEnvironment: (_scope, id) => ({ id, environmentId: id }), resolveWorkspace: () => undefined,
  resolveWorkspaceProject: () => "project", resolveProject: () => undefined,
  resolveAutomation: () => undefined,
  resolveThread: (_scope, id) => id === missing ? undefined : ({ id, environmentId: id === destination ? "other-environment" : "environment", label: threadLabel }),
  resolveThreadFamily: () => undefined, resolveSavedAgent: () => undefined, resolveWorkpad: () => undefined, resolveTask: () => undefined,
  listEnvironments: () => [{ id: "environment", environmentId: "environment" }, { id: "other-environment", environmentId: "other-environment" }],
};
const storedReply: SelectedAssistantResult = { final: { text: "Done." }, unclassified: null };
const allClientTools = ["client.list", "client.settings.get", "client.settings.update", "client.switch_thread", "client.end_interaction", "client.replay_turn", "client.open_url"];
function fixture(backendKind: BackendKind = "pi", adapter: AgentToolAdapter = "cli", boundary = "unrestricted",
  options: { replies?: Partial<Pick<TurnReplySpeechService, "select" | "latestReplyTurnId">>; enabledToolIds?: string[];
    platform?: "android" | "browser" | "electron"; openUrl?: boolean; foreground?: boolean } = {}) {
  const clients = new ClientControlService(); services.push(clients);
  const platform = options.platform ?? "browser";
  const clientState = { ...state, runtime: { ...state.runtime, foreground: options.foreground ?? true } };
  const register = () => clients.register(scope, undefined, { platform,
    capabilities: { navigate: true, openUrl: options.openUrl ?? platform === "android", voice: false, voiceSettings: false }, state: clientState });
  const starting = register(), other = register();
  const originForTurn = vi.fn<() => { clientId: string } | undefined>(() => ({ clientId: starting.clientId }));
  let turn = "turn", owner = "owner", current = true;
  const source = { scope, sourceThreadId, sourceWorkspaceId: "workspace", sourceEnvironmentId: "environment", backendKind };
  const controls = new ClientControlToolService(clients, {
    observeInputRuntime: () => ({ authoritative: current, ownerGeneration: owner, runState: "running", sourceTurnId: turn,
      activeTurnId: turn, sourceTurnStatus: "in_progress", settled: false, firstInput: { operationId: "initial-input" } } as ConversationInputRuntimeObservation),
  }, { originForTurn }, reader,
  { select: () => storedReply, latestReplyTurnId: () => "previous-turn", ...options.replies });
  const select = vi.spyOn(controls.replies, "select"), latestReplyTurnId = vi.spyOn(controls.replies, "latestReplyTurnId");
  const request = vi.spyOn(clients, "request").mockImplementation(async target => ({ status: "applied", state: clientState, client: clients.describe(target) }));
  const approve = vi.fn(async () => "allow" as const);
  const release = vi.fn();
  const acquire = vi.fn(async () => ({ signal: new AbortController().signal, isCurrent: () => true, release }));
  const canonical = new CanonicalInlineAgentToolService({ application: { readThreadStatus: async () => undefined }, clientControls: controls });
  const gate = new SourceScopedAgentToolService(canonical,
{ get: () => ({ enabled: true, revision: 1,
    enabledToolIds: options.enabledToolIds ?? allClientTools,
    presentation: { surface: adapter === "cli" ? "cli" : "native", mode: "progressive" }, resourceScope: {allowOtherEnvironments: boundary === "unrestricted", allowOtherProjects: true},
  }) } as unknown as ThreadAgentToolPolicyRepository,
new AgentToolEnvironmentAuthorityResolver(reader),
{ resolveInScope: () => source },
testAgentToolExecutionAuthority, controls);
  const invoke = (toolId = "client.settings.get", input = {}) => gate.invoke({ source, adapter,
    request: { toolId, schemaVersion: toolId === "client.open_url" ? 1 : 4, requestId: randomUUID(), input }, signal: new AbortController().signal,
    ...(backendKind === "opencode" ? { accessDecisionAuthority: { acquire } } : {}) });
  return { invoke, clients, starting, other, originForTurn, request, select, latestReplyTurnId, approve, acquire, release, canonical,
    changeTurn: () => { turn = "another-turn"; }, changeOwner: () => { owner = "another-owner"; }, loseAuthority: () => { current = false; } };
}

describe("canonical client controls", () => {
  it("redacts out-of-scope voice-thread IDs from device lists and returned settings",async()=>{
    const current=fixture("pi","cli","environment");
    const hiddenState={...state,settings:{revision:2,voice:{audioMode:"off" as const,voiceThreadId:destination,pinDefaultVoiceThread:false,autoListen:false,onlyVoiceThread:false,ignoreOtherDevices:false,followComposerMode:false}}};
    const hidden=current.clients.register(scope,undefined,{platform:"browser",capabilities:{navigate:true,openUrl: false, voice:true,voiceSettings:true},state:hiddenState});
    const listed=await current.invoke("client.list");
    expect(listed).toMatchObject({state:"completed",output:{clients:expect.arrayContaining([expect.objectContaining({clientId:hidden.clientId,settings:expect.objectContaining({voice:expect.objectContaining({voiceThreadId:null})})})])}});
    current.request.mockImplementation(async target=>({status:"applied",state:hiddenState,client:{...current.clients.describe(target),settings:hiddenState.settings}}));
    const result=await current.invoke("client.settings.get");
    expect(result).toMatchObject({state:"completed",output:{state:{settings:{voice:{voiceThreadId:null}}},client:{settings:{voice:{voiceThreadId:null}}}}});
    expect(current.clients.list(scope).find(client=>client.clientId===hidden.clientId)?.settings?.voice.voiceThreadId).toBe(destination);
  });

  it("identifies the turn's starting client in discovery without selecting another connected client", async () => {
    const current = fixture();
    const result = await current.invoke("client.list");
    if (result.state !== "completed") throw new Error(`Unexpected client discovery state: ${result.state}`);
    expect(result.output).toMatchObject({ defaultClientId: current.starting.clientId,
      clients: [{ clientId: current.starting.clientId }, { clientId: current.other.clientId }] });
    expect(current.request).not.toHaveBeenCalled();
  });
  it.each([
    ["pi", "pi_sdk"], ["codex_app_server", "mcp"], ["claude_agent_sdk", "mcp"], ["grok_build", "cli"], ["opencode", "mcp"],
    ["pi", "cli"], ["codex_app_server", "cli"], ["claude_agent_sdk", "cli"], ["opencode", "cli"],
  ] as const)("captures the admitted turn through %s/%s with that backend's authority disposition", async (backend, adapter) => {
    const current = fixture(backend, adapter);
    await current.invoke();
    expect(current.request.mock.calls[0]?.[0].clientId).toBe(current.starting.clientId);
    expect(current.request.mock.calls[0]?.[1]).toMatchObject({ sourceThreadId, sourceTurnId: "turn", action: "settings.get" });
    expect(current.acquire).toHaveBeenCalledTimes(backend === "opencode" ? 1 : 0);
    expect(current.release).toHaveBeenCalledTimes(backend === "opencode" ? 1 : 0);
    await current.invoke("client.settings.get", { clientId: current.other.clientId });
    expect(current.request.mock.calls[1]?.[0].clientId).toBe(current.other.clientId);
    expect(current.approve).not.toHaveBeenCalled();
  });

  it("captures before an asynchronous provider lease and rejects a turn replaced during that check", async () => {
    const current = fixture("opencode", "mcp");
    current.acquire.mockImplementation(async () => {
      current.changeTurn();
      return { signal: new AbortController().signal, isCurrent: () => true, release: current.release };
    });
    await expect(current.invoke()).rejects.toBeDefined();
    expect(current.request).not.toHaveBeenCalled();
  });

  it.each([
    ["changeTurn", "client.switch_thread", { threadId: destination, listen: true }],
    ["changeOwner", "client.switch_thread", { threadId: destination, listen: true }],
    ["loseAuthority", "client.switch_thread", { threadId: destination, listen: true }],
    ["changeTurn", "client.replay_turn", { threadId: destination, turnId: "ended-turn" }],
    ["changeOwner", "client.replay_turn", { threadId: destination, turnId: "ended-turn" }],
    ["loseAuthority", "client.replay_turn", { threadId: destination, turnId: "ended-turn" }],
    ["changeTurn", "client.replay_turn", { threadId: destination }],
    ["loseAuthority", "client.replay_turn", { threadId: destination }],
  ] as const)("denies out-of-scope %s attempts for %s without a user approval", async (change, toolId, input) => {
    const current = fixture("pi", "cli", "environment");

    await expect(current.invoke(toolId, input)).rejects.toBeDefined();
    expect(current.request).not.toHaveBeenCalled(); expect(current.select).not.toHaveBeenCalled();
    expect(current.latestReplyTurnId).not.toHaveBeenCalled(); expect(current.approve).not.toHaveBeenCalled();
  });

  it("authorizes a nested default-thread patch and does not let it bypass the environment boundary", async () => {
    const current = fixture("pi", "cli", "environment");
    await expect(current.invoke("client.settings.update", { expectedRevision: 7, patch: { voice: { voiceThreadId: destination, pinDefaultVoiceThread: true } } })).rejects.toMatchObject({toolError:{code:"permission_denied"}});
    expect(current.approve).not.toHaveBeenCalled();
    expect(current.request).not.toHaveBeenCalled();
  });

  it("sends a blank inventory title as null and bounds a long one without splitting a surrogate pair", async () => {
    const current = fixture();
    threadLabel = "  \t ";
    await current.invoke("client.replay_turn", { turnId: "ended-turn" });
    await current.invoke("client.switch_thread", { threadId: sameEnvironment });
    expect(current.request.mock.calls.map(([, command]) => command.threadTitle)).toEqual([null, null]);
    threadLabel = undefined;
    await current.invoke("client.replay_turn", { turnId: "ended-turn" });
    expect(current.request.mock.calls[2]?.[1].threadTitle).toBeNull();
    threadLabel = `  ${"a".repeat(511)}\u{1F50A} trailing  `;
    await current.invoke("client.replay_turn", { turnId: "ended-turn" });
    expect(current.request.mock.calls[3]?.[1].threadTitle).toBe("a".repeat(511));
    threadLabel = "  Replay me  ";
    await current.invoke("client.replay_turn", { turnId: "ended-turn" });
    expect(current.request.mock.calls[4]?.[1].threadTitle).toBe("Replay me");
  });

  it("excludes client controls from standalone tool clients and rejects unknown settings", async () => {
    const current = fixture();
    expect(current.canonical.catalog("mcp", "principal_client").some(tool => tool.id.startsWith("client."))).toBe(false);
    await expect(current.invoke("client.settings.update", { expectedRevision: 0, patch: { voice: { speechCredential: "secret" } } })).rejects.toBeDefined();
    expect(current.request).not.toHaveBeenCalled();
  });
});

describe("client.open_url", () => {
  const tool = "client.open_url";
  const url = "https://example.com/p/one?size=M|L&contact=sales@example.com#green";
  it.each([
    ["pi", "pi_sdk"], ["pi_native", "pi_rpc"], ["codex_app_server", "mcp"], ["claude_agent_sdk", "mcp"],
    ["opencode", "mcp"], ["antigravity", "mcp"], ["grok_build", "cli"], ["pi", "cli"], ["pi_native", "cli"],
    ["codex_app_server", "cli"], ["claude_agent_sdk", "cli"], ["opencode", "cli"], ["antigravity", "cli"],
  ] as const)("sends a canonical link only to the initiating device via %s/%s", async (backend, adapter) => {
    for (const foreground of [true, false]) {
      const f = fixture(backend, adapter, "environment", { platform: "android", foreground });
      const result = await f.invoke(tool, { url: url.replace("https://example.com", "HTTPS://EXAMPLE.com:443") });
      expect(result).toMatchObject({ state: "completed", output: { status: "applied",
        state: { runtime: { foreground } }, client: { capabilities: { openUrl: true } } } });
      expect(f.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientId: f.starting.clientId }),
        { action: "open_url", sourceThreadId, sourceTurnId: "turn", url }, expect.any(AbortSignal));
    }
  });

  it("keeps the admitted origin through a Steer and rejects a changed turn", async () => {
    const f = fixture("opencode", "mcp", "environment", { platform: "android" });
    f.acquire.mockImplementation(async () => {
      f.originForTurn.mockReturnValue({ clientId: f.other.clientId });
      return { signal: new AbortController().signal, isCurrent: () => true, release: f.release };
    });
    await f.invoke(tool, { url });
    expect(f.request.mock.calls[0]![0].clientId).toBe(f.starting.clientId);
    f.acquire.mockImplementation(async () => {
      f.changeTurn();
      return { signal: new AbortController().signal, isCurrent: () => true, release: f.release };
    });
    await expect(f.invoke(tool, { url })).rejects.toBeDefined();
    expect(f.request).toHaveBeenCalledOnce();
  });

  it("requires a separate grant and a live origin in scope, with no device override", async () => {
    const disabled = fixture("pi", "cli", "environment", { platform: "android", enabledToolIds: allClientTools.filter(id => id !== tool) });
    await expect(disabled.invoke(tool, { url })).rejects.toMatchObject({ toolError: { code: "permission_denied" } });
    const f = fixture("pi", "cli", "environment", { platform: "android" });
    await expect(f.invoke(tool, { url, clientId: f.other.clientId })).rejects.toMatchObject({ toolError: { code: "invalid_input" } });
    f.originForTurn.mockReturnValue(undefined);
    await expect(f.invoke(tool, { url })).rejects.toMatchObject({ toolError: { code: "unavailable" } });
    const foreign = f.clients.register({ ...scope, principalId: "foreign" }, undefined,
      { platform: "android", capabilities: { navigate: true, openUrl: true, voice: true, voiceSettings: true }, state });
    f.originForTurn.mockReturnValue({ clientId: foreign.clientId });
    await expect(f.invoke(tool, { url })).rejects.toMatchObject({ toolError: { code: "unavailable" } });
    expect(f.request).not.toHaveBeenCalled();
  });

  it("rejects invalid URLs before dispatch and bounds both raw and encoded length", async () => {
    const f = fixture("pi", "cli", "environment", { platform: "android" });
    for (const invalid of ["https:example.com", "https:///x", "https://", "http://example.com", "intent://x", "file:///x",
      "https://@example.com/", "https://user:pass@example.com", "https://ex\tample.com/", "https://example.com\\@other.com/",
      "https://example.com/a b", "https://example.com:65536/", url + "ø".repeat(400), url + "x".repeat(2048)]) {
      await expect(f.invoke(tool, { url: invalid })).rejects.toMatchObject({ toolError: { code: "invalid_input" } });
    }
    expect(f.request).not.toHaveBeenCalled();
    await f.invoke(tool, { url: url.padEnd(2048, "x") });
    expect(f.request).toHaveBeenCalledOnce();
  });

  it.each(["browser", "electron", "android"] as const)("does not send the URL to an unsupported %s client", async platform => {
    const f = fixture("pi", "cli", "environment", { platform, openUrl: false });
    await expect(f.invoke(tool, { url })).resolves.toMatchObject({ output: { status: "noop", reason: "open_url_unsupported" } });
    expect(f.request).not.toHaveBeenCalled();
  });
});

describe("client.replay_turn", () => {
  const replay = (current: ReturnType<typeof fixture>, input: Record<string, unknown>, result?: Omit<ClientActionResult, "state">) => {
    if (result) current.request.mockImplementation(async target => ({ ...result, state, client: current.clients.describe(target) }));
    return current.invoke("client.replay_turn", input);
  };

  it.each([
    ["pi", "pi_sdk"], ["codex_app_server", "mcp"], ["claude_agent_sdk", "mcp"], ["grok_build", "cli"], ["opencode", "mcp"],
    ["pi", "cli"], ["codex_app_server", "cli"], ["claude_agent_sdk", "cli"], ["opencode", "cli"],
  ] as const)("queues this thread's previous reply for {} on the starting client through %s/%s", async (backend, adapter) => {
    const current = fixture(backend, adapter);
    const result = await replay(current, {}, { status: "applied", reason: "replay_playing" });
    expect(result).toMatchObject({ state: "completed", output: { status: "applied", reason: "replay_playing", client: { clientId: current.starting.clientId } } });
    expect(current.latestReplyTurnId).toHaveBeenCalledExactlyOnceWith(scope, sourceThreadId);
    expect(current.select).toHaveBeenCalledExactlyOnceWith(scope, sourceThreadId, "previous-turn", expect.objectContaining({ action: "replay_turn" }));
    expect(current.request).toHaveBeenCalledOnce();
    const [target, command] = current.request.mock.calls[0]!;
    expect(target.clientId).toBe(current.starting.clientId);
    expect(command).toEqual({ action: "replay_turn", sourceThreadId, sourceTurnId: "turn", threadId: sourceThreadId,
      threadTitle: "Destination", turnId: "previous-turn", assistantResult: storedReply });
    expect(current.approve).not.toHaveBeenCalled();
    expect(current.acquire).toHaveBeenCalledTimes(backend === "opencode" ? 1 : 0);
  });

  it.each([
    ["applied", "replay_queued"], ["noop", "replay_already_queued"], ["noop", "voice_off"], ["noop", "voice_not_ready"], ["noop", "voice_unsupported"],
  ] as const)("passes the client's %s %s result through unchanged", async (status, reason) => {
    const current = fixture();
    expect(await replay(current, { turnId: "ended-turn" }, { status, reason })).toMatchObject({ state: "completed", output: { status, reason } });
  });

  it.each(["voice_reply_empty", "voice_queue_full"])("reports a failed %s replay as unavailable with the client's reason", async reason => {
    const current = fixture();
    await expect(replay(current, { turnId: "ended-turn" }, { status: "failed", reason })).rejects.toMatchObject({
      toolError: { code: "unavailable", message: `The client rejected the request: ${reason}.`, retryable: false },
    });
  });

  it("resolves an omitted turn in the named thread and never for an explicit turn", async () => {
    const current = fixture();
    await replay(current, { threadId: sameEnvironment });
    expect(current.latestReplyTurnId).toHaveBeenCalledExactlyOnceWith(scope, sameEnvironment);
    expect(current.request.mock.calls[0]?.[1]).toMatchObject({ threadId: sameEnvironment, turnId: "previous-turn" });
    current.latestReplyTurnId.mockClear();
    for (const input of [{ turnId: "earlier-turn" }, { threadId: sameEnvironment, turnId: "earlier-turn" }]) await replay(current, input);
    expect(current.latestReplyTurnId).not.toHaveBeenCalled();
    expect(current.request.mock.calls.slice(1).map(([, command]) => [command.threadId, command.turnId]))
      .toEqual([[sourceThreadId, "earlier-turn"], [sameEnvironment, "earlier-turn"]]);
  });

  it("fails as not found when the thread has no stored reply or its latest turn has no text", async () => {
    const empty = fixture(undefined, undefined, undefined, { replies: { latestReplyTurnId: () => null } });
    await expect(replay(empty, {})).rejects.toMatchObject({ toolError: { code: "not_found", message: "Sedes stored no reply for that thread; its turns may not have ended yet." } });
    expect(empty.select).not.toHaveBeenCalled();
    const silent = fixture(undefined, undefined, undefined, { replies: { select: () => null } });
    await expect(replay(silent, { threadId: sameEnvironment })).rejects.toMatchObject({
      toolError: { code: "not_found", message: "Sedes stored no reply for that thread; its turns may not have ended yet." } });
    for (const current of [empty, silent]) expect(current.request).not.toHaveBeenCalled();
  });

  it("rejects the in-progress source turn but replays the same turn id in another thread", async () => {
    const current = fixture();
    for (const input of [{ turnId: "turn" }, { threadId: sourceThreadId, turnId: "turn" }]) {
      await expect(replay(current, input)).rejects.toMatchObject({ toolError: { code: "invalid_input", message: "The turn has not ended." } });
    }
    expect(current.select).not.toHaveBeenCalled(); expect(current.request).not.toHaveBeenCalled();
    await replay(current, { threadId: sameEnvironment, turnId: "turn" });
    expect(current.select).toHaveBeenCalledExactlyOnceWith(scope, sameEnvironment, "turn", expect.any(Object));
    expect(current.request.mock.calls[0]?.[1]).toMatchObject({ threadId: sameEnvironment, turnId: "turn", sourceTurnId: "turn" });
  });

  it("does not find unknown, foreign, unapproved, or vanished threads and never reads their replies", async () => {
    const current = fixture("pi", "cli", "environment");
    await expect(replay(current, { threadId: missing, turnId: "ended-turn" })).rejects.toMatchObject({ toolError: { code: "not_found" } });
    current.approve.mockResolvedValueOnce("deny" as never);
    await expect(replay(current, { threadId: destination, turnId: "ended-turn" })).rejects.toMatchObject({ toolError: { code: "permission_denied" } });
    // A thread that disappears after admission is rechecked at execution.
    const resolveThread = vi.spyOn(reader, "resolveThread");
    resolveThread.mockImplementationOnce((_scope, id) => ({ id, environmentId: "environment", label: "Destination" })).mockImplementationOnce(() => undefined);
    await expect(replay(current, { threadId: sameEnvironment, turnId: "ended-turn" })).rejects.toMatchObject({ toolError: { code: "not_found" } });
    resolveThread.mockRestore();
    await expect(replay(current, { threadId: missing })).rejects.toMatchObject({ toolError: { code: "not_found" } });
    expect(current.select).not.toHaveBeenCalled(); expect(current.latestReplyTurnId).not.toHaveBeenCalled();
    expect(current.request).not.toHaveBeenCalled();
  });

  it("fails as not found when Sedes stored no reply for the turn", async () => {
    const current = fixture(undefined, undefined, undefined, { replies: { select: () => null } });
    await expect(replay(current, { turnId: "unsubmitted-turn" })).rejects.toMatchObject({
      toolError: { code: "not_found", message: "Sedes stored no reply for that turn; it may not have ended yet." },
    });
    expect(current.request).not.toHaveBeenCalled();
  });

  it("targets only an explicit client in the same principal scope and never falls back", async () => {
    const current = fixture();
    await replay(current, { clientId: current.other.clientId, turnId: "ended-turn" });
    expect(current.request.mock.calls[0]?.[0].clientId).toBe(current.other.clientId);
    const foreign = current.clients.register({ ...scope, principalId: "foreign" }, undefined,
      { platform: "android", capabilities: { navigate: true, openUrl: true, voice: true, voiceSettings: true }, state });
    for (const clientId of [foreign.clientId, randomUUID()]) {
      await expect(replay(current, { clientId, turnId: "ended-turn" })).rejects.toMatchObject({ toolError: { code: "unavailable" } });
    }
    expect(current.request).toHaveBeenCalledOnce();
  });

  it("is not granted by a policy that enabled only the earlier client controls", async () => {
    const current = fixture("pi", "cli", "unrestricted", { enabledToolIds: allClientTools.filter(id => id !== "client.replay_turn") });
    await expect(replay(current, { turnId: "ended-turn" })).rejects.toBeDefined();
    expect(current.select).not.toHaveBeenCalled(); expect(current.request).not.toHaveBeenCalled();
    await expect(current.invoke("client.settings.get")).resolves.toMatchObject({ state: "completed" });
  });

  it("fits a large stored reply beside the delivered command within 64 KiB", async () => {
    // Every unit escapes or widens in JSON, so the raw text alone is far over the budget.
    const large = "\"é\n".repeat(20_000);
    const replies = new TurnReplySpeechService({
      inventory: { getThread: () => ({}) as never },
      completions: {
        latestClassifiedResult: () => ({ partial: null, provisional: { text: large }, final: { text: large }, unclassified: null }),
        latestAssistantResult: () => ({ text: large }),
        latestReplyTurnId: () => "ended-turn",
      },
      notifications: { read: () => ({ assistantResultPhases: ["provisional", "final", "unclassified"] }) as never },
    });
    threadLabel = "\u{1F50A}".repeat(256);
    const current = fixture(undefined, undefined, undefined,
      { replies: { select: replies.select.bind(replies), latestReplyTurnId: replies.latestReplyTurnId.bind(replies) } });
    current.request.mockRestore();
    const invocation = replay(current, { turnId: "ended-turn" });
    const { commands } = await current.clients.poll(scope, current.starting.connectionToken, undefined, { state, acknowledgements: [] }, new AbortController().signal);
    expect(commands).toHaveLength(1);
    const command = clientCommandSchema.parse(commands[0]);
    expect(serializedUtf8Bytes(command)).toBeLessThanOrEqual(65_536);
    expect(serializedUtf8Bytes(command)).toBeGreaterThan(60_000);
    expect(command).toMatchObject({ action: "replay_turn", turnId: "ended-turn", threadTitle: "\u{1F50A}".repeat(256),
      assistantResult: { provisional: { truncation: { reason: "byte_limit" } }, unclassified: null } });
    expect(command.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
    const done = new AbortController(); done.abort();
    await current.clients.poll(scope, current.starting.connectionToken, undefined,
      { state, acknowledgements: [{ id: command.id, result: { status: "applied", reason: "replay_queued", state } }] }, done.signal);
    await expect(invocation).resolves.toMatchObject({ state: "completed", output: { status: "applied", reason: "replay_queued" } });
  });
});
